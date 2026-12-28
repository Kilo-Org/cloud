import 'server-only';

import { randomUUID } from 'node:crypto';
import { TRPCError } from '@trpc/server';
import { and, asc, eq, gt, isNotNull, isNull, or, sql } from 'drizzle-orm';
import { z } from 'zod';
import {
  agent_configs,
  platform_access_token_credentials,
  platform_integrations,
  platform_oauth_credentials,
} from '@kilocode/db/schema';
import {
  GITLAB_CREDENTIALS_READ_SCOPE,
  UTS_WORKFLOW_GRANT_MIGRATE_GIT_FORGE_PATH,
  UTS_WORKFLOW_GRANT_MIGRATE_GIT_FORGE_REVOKE_PATH,
  UTS_WORKFLOW_GRANT_MIGRATE_GIT_FORGE_SCOPE,
  WorkflowGrantMigrateGitForgeResponseSchema,
  WorkflowGrantMigrateGitForgeRevokeResponseSchema,
} from '@kilocode/uts-contracts';
import { db } from '@kilocode/web-shared/lib/drizzle';
import { getDeferredRedisClient, type RedisClient } from '@kilocode/web-shared/lib/redis';
import { stsServiceTokenFrom } from '@kilocode/web-shared/lib/sts-service-tokens';
import { logExceptInTest } from '@kilocode/web-shared/lib/utils.server';
import {
  GITLAB_FORGE_GRANT_METADATA_KEY,
  readGitLabForgeGrantBinding,
} from '@kilocode/worker-utils/gitlab-credential';
import { sanitizedExceptionName } from '@kilocode/worker-utils/scheduled-job-observability';
import type { AgentConfigOwner } from '@/lib/agent-config/db/agent-configs';
import { enrollSelectedGitLabProjects } from '../../gitlab-service';
import { gitForgeUtsConnection, type GitForgeGrantCreation } from '../git-forge-grants';
import { GitLabAuthenticationError, GitLabProjectAccessTokenPermissionError } from './adapter';
import { configSelectedGitLabProjectIds } from '@/lib/code-reviews/core/repository-selection';
import { classifyGitLabProjectEnrollmentError } from './forge-grant';

const UTS_REQUEST_TIMEOUT_MS = 8_000;
const BATCH_SIZE = 20;
const MAX_SCANNED_PER_TICK = 50;
const MAX_DB_ROWS_PER_TICK = 200;
const MAX_ENROLLED_PER_TICK = 20;

export const GITLAB_FORGE_GRANT_BACKFILL_LOCK_KEY = 'gitlab:forge-grant-backfill:lock';
const LOCK_TTL_SECONDS = 120;

export const GITLAB_FORGE_GRANT_BACKFILL_CURSOR_KEY = 'gitlab:forge-grant-backfill:cursor';
const CURSOR_TTL_SECONDS = 24 * 60 * 60;

export const GITLAB_FORGE_GRANT_BACKFILL_COOLDOWN_KEY_PREFIX =
  'gitlab:forge-grant-backfill:cooldown:';
const NON_RETRYABLE_COOLDOWN_SECONDS = 6 * 60 * 60;
const SUBJECT_NOT_FOUND_COOLDOWN_SECONDS = 60 * 60;
const RETRYABLE_COOLDOWN_SECONDS = 15 * 60;

export const GITLAB_FORGE_GRANT_BACKFILL_PENDING_REVOKES_KEY =
  'gitlab:forge-grant-backfill:pending-revokes';
const PENDING_REVOKES_TTL_SECONDS = 7 * 24 * 60 * 60;
const MAX_PENDING_REVOKES = 500;
const MAX_PENDING_REVOKES_DRAIN_PER_TICK = 25;

// Deletes the single-flight lock only while this tick's token still owns it.
const RELEASE_LOCK_SCRIPT = `
if redis.call('GET', KEYS[1]) == ARGV[1] then
  return redis.call('DEL', KEYS[1])
end
return 0
`;

// Per-process guard so concurrent ticks do not overlap even when Redis is unavailable.
let localRunInFlight = false;

export const PendingGitLabForgeGrantRevokeSchema = z.discriminatedUnion('kind', [
  z.strictObject({
    kind: z.literal('grant_id'),
    integrationId: z.uuid(),
    userId: z.string().min(1).max(255),
    grantId: z.uuid(),
  }),
  z.strictObject({
    kind: z.literal('derived'),
    integrationId: z.uuid(),
    userId: z.string().min(1).max(255),
    idempotencyKey: z.string().min(1).max(255),
    scopes: z.array(z.string().min(1)).min(1),
    org: z.uuid().optional(),
  }),
]);

export type PendingGitLabForgeGrantRevoke = z.infer<typeof PendingGitLabForgeGrantRevokeSchema>;

export type GitLabForgeGrantBackfillSummary = {
  enabled: boolean;
  scanned: number;
  enrolled: number;
  skipped: number;
  unavailable: number;
};

/**
 * Whether the scheduled server-side GitLab `git-forge` grant backfill is enabled. Default off:
 * nothing scans or calls UTS until `UTS_GITLAB_FORGE_GRANT_BACKFILL=on`.
 */
export function isGitLabForgeGrantBackfillEnabled(): boolean {
  return process.env.UTS_GITLAB_FORGE_GRANT_BACKFILL === 'on';
}

/**
 * Per-attempt idempotency key for one migration mint. Using a fresh `attemptId` (UUID) per mint
 * ensures that revoking an abandoned grant on a transient failure never poisons future retries.
 */
export function gitlabForgeGrantMigrationIdempotencyKey(
  integrationId: string,
  attemptId: string
): string {
  return `gitlab-backfill:${integrationId}:${attemptId}`;
}

function normalizeIsoDatetime(value: string | null | undefined): string | null {
  if (!value) return null;
  const parsed = Date.parse(value);
  if (!Number.isFinite(parsed)) return null;
  return new Date(parsed).toISOString();
}

function responseErrorCode(body: unknown): string | undefined {
  if (typeof body !== 'object' || body === null || !('error' in body)) return undefined;
  return typeof body.error === 'string' ? body.error : undefined;
}

async function deferredRedis(): Promise<RedisClient | null> {
  try {
    return await getDeferredRedisClient();
  } catch {
    return null;
  }
}

function cooldownKey(integrationId: string): string {
  return `${GITLAB_FORGE_GRANT_BACKFILL_COOLDOWN_KEY_PREFIX}${integrationId}`;
}

function pendingRevokeField(intent: PendingGitLabForgeGrantRevoke): string {
  return intent.kind === 'grant_id'
    ? `grant:${intent.grantId.toLowerCase()}`
    : `derived:${intent.idempotencyKey}`;
}

function boundGrantIdFromMetadata(metadata: unknown): string | null {
  const binding = readGitLabForgeGrantBinding(metadata);
  if (binding !== null) return binding.grant_id;
  if (typeof metadata !== 'object' || metadata === null || Array.isArray(metadata)) return null;
  const raw = Reflect.get(metadata, GITLAB_FORGE_GRANT_METADATA_KEY);
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) return null;
  const rawId = Reflect.get(raw, 'grant_id') ?? Reflect.get(raw, 'grantId');
  return typeof rawId === 'string' && rawId.length > 0 ? rawId : null;
}

async function readGitLabForgeGrantBindingState(
  integrationId: string,
  grantId: string
): Promise<'bound' | 'unbound' | 'unknown'> {
  try {
    const [row] = await db
      .select({ metadata: platform_integrations.metadata })
      .from(platform_integrations)
      .where(eq(platform_integrations.id, integrationId))
      .limit(1);
    const boundId = boundGrantIdFromMetadata(row?.metadata);
    return boundId !== null && boundId.toLowerCase() === grantId.toLowerCase()
      ? 'bound'
      : 'unbound';
  } catch {
    return 'unknown';
  }
}

async function enqueuePendingRevoke(
  redis: RedisClient | null,
  intent: PendingGitLabForgeGrantRevoke
): Promise<void> {
  if (redis === null) {
    logExceptInTest(
      JSON.stringify({
        event: 'gitlab_forge_grant_backfill.pending_revoke_unrecorded',
        integrationId: intent.integrationId,
        arm: intent.kind,
      })
    );
    return;
  }
  const field = pendingRevokeField(intent);
  try {
    const length = await redis.hlen(GITLAB_FORGE_GRANT_BACKFILL_PENDING_REVOKES_KEY);
    if (length >= MAX_PENDING_REVOKES) {
      const exists = await redis.hexists(GITLAB_FORGE_GRANT_BACKFILL_PENDING_REVOKES_KEY, field);
      if (exists === 0) {
        logExceptInTest(
          JSON.stringify({
            event: 'gitlab_forge_grant_backfill.pending_revokes_full',
            integrationId: intent.integrationId,
            arm: intent.kind,
          })
        );
        return;
      }
    }
    await redis.hset(GITLAB_FORGE_GRANT_BACKFILL_PENDING_REVOKES_KEY, {
      [field]: JSON.stringify(intent),
    });
    await redis.expire(
      GITLAB_FORGE_GRANT_BACKFILL_PENDING_REVOKES_KEY,
      PENDING_REVOKES_TTL_SECONDS
    );
  } catch {
    logExceptInTest(
      JSON.stringify({
        event: 'gitlab_forge_grant_backfill.pending_revoke_unrecorded',
        integrationId: intent.integrationId,
        arm: intent.kind,
      })
    );
  }
}

async function drainPendingRevokes(redis: RedisClient | null, deadlineMs: number): Promise<void> {
  if (redis === null || Date.now() >= deadlineMs) return;
  let cursor = '0';
  let attempted = 0;
  try {
    for (
      let page = 0;
      page < MAX_PENDING_REVOKES_DRAIN_PER_TICK &&
      attempted < MAX_PENDING_REVOKES_DRAIN_PER_TICK &&
      Date.now() < deadlineMs;
      page += 1
    ) {
      const [next, fields] = await redis.hscan(
        GITLAB_FORGE_GRANT_BACKFILL_PENDING_REVOKES_KEY,
        cursor,
        { count: MAX_PENDING_REVOKES_DRAIN_PER_TICK - attempted }
      );
      for (
        let i = 0;
        i + 1 < fields.length &&
        attempted < MAX_PENDING_REVOKES_DRAIN_PER_TICK &&
        Date.now() < deadlineMs;
        i += 2
      ) {
        const field = fields[i];
        const raw = fields[i + 1];
        if (typeof field !== 'string' || typeof raw !== 'string') continue;
        let parsedJson: unknown;
        try {
          parsedJson = JSON.parse(raw);
        } catch {
          continue;
        }
        const parsed = PendingGitLabForgeGrantRevokeSchema.safeParse(parsedJson);
        if (!parsed.success) continue;
        const intent = parsed.data;
        attempted += 1;

        if (intent.kind === 'grant_id') {
          const bindingState = await readGitLabForgeGrantBindingState(
            intent.integrationId,
            intent.grantId
          );
          if (bindingState === 'bound') {
            await redis
              .hdel(GITLAB_FORGE_GRANT_BACKFILL_PENDING_REVOKES_KEY, field)
              .catch(() => undefined);
            continue;
          }
          if (bindingState === 'unknown') {
            continue;
          }
        }

        const confirmed = await revokeMigratedGitLabForgeGrant(intent);
        if (confirmed) {
          await redis
            .hdel(GITLAB_FORGE_GRANT_BACKFILL_PENDING_REVOKES_KEY, field)
            .catch(() => undefined);
        }
      }
      const nextCursor = String(next);
      if (nextCursor === '0') break;
      cursor = nextCursor;
    }
  } catch {
    logExceptInTest(
      JSON.stringify({ event: 'gitlab_forge_grant_backfill.pending_revokes_drain_unavailable' })
    );
  }
}

async function readScanCursor(redis: RedisClient | null): Promise<string | null> {
  if (redis === null) return null;
  try {
    const raw = await redis.get<string>(GITLAB_FORGE_GRANT_BACKFILL_CURSOR_KEY);
    const parsed = z.uuid().safeParse(raw);
    return parsed.success ? parsed.data : null;
  } catch {
    return null;
  }
}

async function checkpointScanCursor(
  redis: RedisClient | null,
  input: {
    previous: string | null;
    lastIntegrationId: string | null;
    reachedEndOfTable: boolean;
  }
): Promise<void> {
  if (redis === null) return;
  try {
    if (input.reachedEndOfTable) {
      if (input.previous !== null) {
        await redis.del(GITLAB_FORGE_GRANT_BACKFILL_CURSOR_KEY);
      }
    } else if (input.lastIntegrationId !== null && input.lastIntegrationId !== input.previous) {
      await redis.set(GITLAB_FORGE_GRANT_BACKFILL_CURSOR_KEY, input.lastIntegrationId, {
        ex: CURSOR_TTL_SECONDS,
      });
    }
  } catch {
    logExceptInTest(JSON.stringify({ event: 'gitlab_forge_grant_backfill.cursor_unavailable' }));
  }
}

async function readCooledDownIntegrationIds(
  redis: RedisClient | null,
  integrationIds: readonly string[]
): Promise<ReadonlySet<string>> {
  if (redis === null || integrationIds.length === 0) return new Set();
  try {
    const keys = integrationIds.map(cooldownKey);
    const values = await redis.mget<(string | null)[]>(...keys);
    const cooledDown = new Set<string>();
    values.forEach((value, index) => {
      const id = integrationIds[index];
      if (value !== null && id !== undefined) cooledDown.add(id);
    });
    return cooledDown;
  } catch {
    return new Set();
  }
}

async function setIntegrationCooldown(
  redis: RedisClient | null,
  integrationId: string,
  seconds: number,
  reason: string
): Promise<void> {
  if (redis === null) return;
  try {
    await redis.set(cooldownKey(integrationId), reason, { ex: seconds });
  } catch {
    logExceptInTest(JSON.stringify({ event: 'gitlab_forge_grant_backfill.cooldown_unavailable' }));
  }
}

function isPermanentGitLabProviderRefusal(error: unknown): boolean {
  if (classifyGitLabProjectEnrollmentError(error).kind === 'project_permanent') {
    return true;
  }
  if (
    error instanceof GitLabAuthenticationError ||
    error instanceof GitLabProjectAccessTokenPermissionError
  ) {
    return true;
  }
  if (error instanceof TRPCError) {
    if (error.code === 'UNAUTHORIZED' || error.code === 'FORBIDDEN') {
      return true;
    }
    if (error.cause !== undefined && error.cause !== error) {
      return isPermanentGitLabProviderRefusal(error.cause);
    }
  }
  return false;
}

/**
 * Mints one audited `git-forge` migration grant for a pre-cutover GitLab connection via
 * `POST /internal/workflow-grants/migrate-git-forge`. On an ambiguous network/timeout error where
 * UTS may have committed, immediately attempts derived-arm revocation and persists a durable retry
 * intent if retirement is not confirmed.
 */
export async function migrateGitLabForgeGrant(input: {
  integrationId: string;
  userId: string;
  org?: string;
  authorizedAt: string;
  idempotencyKey: string;
  scopes?: readonly string[];
  signal?: AbortSignal;
  redis?: RedisClient | null;
}): Promise<GitForgeGrantCreation> {
  const scopes = input.scopes ?? [GITLAB_CREDENTIALS_READ_SCOPE];
  if (scopes.length !== 1 || scopes[0] !== GITLAB_CREDENTIALS_READ_SCOPE) {
    return { kind: 'denied' };
  }
  const connection = await gitForgeUtsConnection();
  if (connection === null) return { kind: 'unavailable' };

  let sts: string;
  try {
    sts = await stsServiceTokenFrom(connection.sts, {
      audience: 'uts',
      scope: UTS_WORKFLOW_GRANT_MIGRATE_GIT_FORGE_SCOPE,
    });
  } catch {
    return { kind: 'unavailable' };
  }

  if (input.signal?.aborted) return { kind: 'unavailable' };

  const timeoutSignal = AbortSignal.timeout(UTS_REQUEST_TIMEOUT_MS);
  const signal = input.signal ? AbortSignal.any([input.signal, timeoutSignal]) : timeoutSignal;

  const retireAmbiguousMint = async (): Promise<void> => {
    const derivedIntent: PendingGitLabForgeGrantRevoke = {
      kind: 'derived',
      integrationId: input.integrationId,
      userId: input.userId,
      idempotencyKey: input.idempotencyKey,
      scopes: [GITLAB_CREDENTIALS_READ_SCOPE],
      ...(input.org === undefined ? {} : { org: input.org }),
    };
    const confirmed = await revokeMigratedGitLabForgeGrant(derivedIntent);
    if (!confirmed) {
      const redis = input.redis === undefined ? await deferredRedis() : input.redis;
      await enqueuePendingRevoke(redis, derivedIntent);
    }
  };

  let response: Response;
  try {
    response = await fetch(new URL(UTS_WORKFLOW_GRANT_MIGRATE_GIT_FORGE_PATH, connection.issuer), {
      method: 'POST',
      headers: { Authorization: `Bearer ${sts}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        user_id: input.userId,
        scopes: [GITLAB_CREDENTIALS_READ_SCOPE],
        ...(input.org === undefined ? {} : { org: input.org }),
        authorized_at: input.authorizedAt,
        idempotency_key: input.idempotencyKey,
      }),
      cache: 'no-store',
      redirect: 'error',
      signal,
    });
  } catch {
    await retireAmbiguousMint();
    return { kind: 'unavailable' };
  }

  const body: unknown = await response.json().catch(() => null);
  if (response.status === 201) {
    const answer = WorkflowGrantMigrateGitForgeResponseSchema.safeParse(body);
    if (answer.success) {
      return { kind: 'created', grantId: answer.data.grant_id };
    }
    await retireAmbiguousMint();
    return { kind: 'unavailable' };
  }

  const error = responseErrorCode(body);
  if (response.status === 403) {
    if (error === 'subject_revoked') return { kind: 'subject_revoked' };
    if (error === 'org_denied' || error === 'sso_required') return { kind: 'denied' };
    return { kind: 'unavailable' };
  }
  if (response.status === 404) {
    if (error === 'subject_not_found' && response.headers.get('X-Kilo-Subject-Absent') === '1') {
      return { kind: 'denied', reason: 'subject_not_found' };
    }
    return { kind: 'unavailable' };
  }
  if (response.status === 400) {
    return { kind: 'denied' };
  }
  return { kind: 'unavailable' };
}

/**
 * Retires a migration grant minted during backfill that could not be bound to the integration.
 * Supports both the `grant_id` arm (when the mint returned a grant id) and the derived arm (when
 * the mint threw/timed out ambiguously). Uses an independent timeout signal so an expired batch
 * deadline does not cancel retirement.
 */
export async function revokeMigratedGitLabForgeGrant(
  input: PendingGitLabForgeGrantRevoke
): Promise<boolean> {
  const connection = await gitForgeUtsConnection();
  if (connection === null) {
    logExceptInTest(
      JSON.stringify({
        event: 'gitlab_forge_grant_backfill.revoke_unavailable',
        integrationId: input.integrationId,
        arm: input.kind,
      })
    );
    return false;
  }

  const requestBody =
    input.kind === 'grant_id'
      ? {
          grant_id: input.grantId,
          user_id: input.userId,
        }
      : {
          idempotency_key: input.idempotencyKey,
          user_id: input.userId,
          scopes: [...input.scopes],
          ...(input.org === undefined ? {} : { org: input.org }),
        };

  let response: Response;
  try {
    const sts = await stsServiceTokenFrom(connection.sts, {
      audience: 'uts',
      scope: UTS_WORKFLOW_GRANT_MIGRATE_GIT_FORGE_SCOPE,
    });
    response = await fetch(
      new URL(UTS_WORKFLOW_GRANT_MIGRATE_GIT_FORGE_REVOKE_PATH, connection.issuer),
      {
        method: 'POST',
        headers: { Authorization: `Bearer ${sts}`, 'Content-Type': 'application/json' },
        body: JSON.stringify(requestBody),
        cache: 'no-store',
        redirect: 'error',
        signal: AbortSignal.timeout(UTS_REQUEST_TIMEOUT_MS),
      }
    );
  } catch {
    logExceptInTest(
      JSON.stringify({
        event: 'gitlab_forge_grant_backfill.revoke_failed',
        integrationId: input.integrationId,
        arm: input.kind,
        reason: 'network_error',
      })
    );
    return false;
  }

  if (response.status === 200) {
    const body: unknown = await response.json().catch(() => null);
    if (WorkflowGrantMigrateGitForgeRevokeResponseSchema.safeParse(body).success) {
      return true;
    }
  }

  logExceptInTest(
    JSON.stringify({
      event: 'gitlab_forge_grant_backfill.revoke_failed',
      integrationId: input.integrationId,
      arm: input.kind,
      status: response.status,
    })
  );
  return false;
}

type PrimaryCredentialSnapshot = {
  credentialTable: 'pat' | 'oauth';
  credentialId: string;
  credentialVersion: number;
  authorizedByUserId: string | null;
  authorizedAt: string | null;
};

async function readPrimaryCredentialSnapshot(
  integrationId: string,
  integrationType: string | null
): Promise<PrimaryCredentialSnapshot | null> {
  if (integrationType !== 'pat') {
    const [oauth] = await db
      .select({
        id: platform_oauth_credentials.id,
        version: platform_oauth_credentials.credential_version,
        authorizedByUserId: platform_oauth_credentials.authorized_by_user_id,
        createdAt: platform_oauth_credentials.created_at,
      })
      .from(platform_oauth_credentials)
      .where(
        and(
          eq(platform_oauth_credentials.platform_integration_id, integrationId),
          isNull(platform_oauth_credentials.revoked_at)
        )
      )
      .limit(1);
    if (oauth) {
      return {
        credentialTable: 'oauth',
        credentialId: oauth.id,
        credentialVersion: oauth.version,
        authorizedByUserId: oauth.authorizedByUserId,
        authorizedAt: oauth.createdAt,
      };
    }
  }

  const [pat] = await db
    .select({
      id: platform_access_token_credentials.id,
      version: platform_access_token_credentials.credential_version,
      authorizedByUserId: platform_access_token_credentials.authorized_by_user_id,
      providerVerifiedAt: platform_access_token_credentials.provider_verified_at,
      createdAt: platform_access_token_credentials.created_at,
    })
    .from(platform_access_token_credentials)
    .where(
      and(
        eq(platform_access_token_credentials.platform_integration_id, integrationId),
        isNull(platform_access_token_credentials.provider_resource_id),
        eq(platform_access_token_credentials.provider_credential_type, 'personal_access_token')
      )
    )
    .limit(1);

  return pat
    ? {
        credentialTable: 'pat',
        credentialId: pat.id,
        credentialVersion: pat.version,
        authorizedByUserId: pat.authorizedByUserId,
        authorizedAt: pat.providerVerifiedAt ?? pat.createdAt,
      }
    : null;
}

/**
 * Bounded, time-budgeted backfill of pre-cutover GitLab integrations that have an enabled
 * code-review config and lack the `uts_forge_grant` metadata key. Tombstoned connections
 * (`uts_forge_grant: null`) are never selected or modified.
 */
export async function backfillGitLabForgeGrants(
  deadlineMs: number
): Promise<GitLabForgeGrantBackfillSummary> {
  if (!isGitLabForgeGrantBackfillEnabled()) {
    return { enabled: false, scanned: 0, enrolled: 0, skipped: 0, unavailable: 0 };
  }

  const summary: GitLabForgeGrantBackfillSummary = {
    enabled: true,
    scanned: 0,
    enrolled: 0,
    skipped: 0,
    unavailable: 0,
  };
  if (Date.now() >= deadlineMs || localRunInFlight) return summary;

  localRunInFlight = true;
  let redis = await deferredRedis();
  let lockRedis: RedisClient | null = null;
  const lockToken = randomUUID();

  try {
    if (redis !== null) {
      try {
        const claimed = await redis.set(GITLAB_FORGE_GRANT_BACKFILL_LOCK_KEY, lockToken, {
          nx: true,
          ex: LOCK_TTL_SECONDS,
        });
        if (claimed === null) {
          return summary;
        }
        lockRedis = redis;
      } catch {
        // A timed-out SET may still have landed in Redis; keep `lockRedis` so `finally` runs
        // a safe token-checked release, while degrading the rest of the tick to no-Redis mode.
        lockRedis = redis;
        redis = null;
        logExceptInTest(JSON.stringify({ event: 'gitlab_forge_grant_backfill.lock_unavailable' }));
      }
    }

    await drainPendingRevokes(redis, deadlineMs);
    if (Date.now() >= deadlineMs) return summary;

    const controller = new AbortController();
    const timeout = setTimeout(
      () => controller.abort(new Error('GitLab forge grant backfill deadline exceeded')),
      Math.max(1, deadlineMs - Date.now())
    );
    timeout.unref?.();

    try {
      const initialCursor = await readScanCursor(redis);
      let lastIntegrationId: string | null = initialCursor;
      let reachedEndOfTable = false;
      let dbRowsVisited = 0;

      while (
        Date.now() < deadlineMs &&
        !controller.signal.aborted &&
        summary.scanned < MAX_SCANNED_PER_TICK &&
        summary.enrolled < MAX_ENROLLED_PER_TICK &&
        dbRowsVisited < MAX_DB_ROWS_PER_TICK
      ) {
        const limit = Math.min(BATCH_SIZE, MAX_DB_ROWS_PER_TICK - dbRowsVisited);
        const candidates = await db
          .select({
            integrationId: platform_integrations.id,
            integrationType: platform_integrations.integration_type,
            ownedByUserId: platform_integrations.owned_by_user_id,
            ownedByOrganizationId: platform_integrations.owned_by_organization_id,
            createdByUserId: platform_integrations.created_by_user_id,
            config: agent_configs.config,
          })
          .from(platform_integrations)
          .innerJoin(
            agent_configs,
            and(
              eq(agent_configs.platform, 'gitlab'),
              eq(agent_configs.agent_type, 'code_review'),
              eq(agent_configs.is_enabled, true),
              or(
                and(
                  isNotNull(platform_integrations.owned_by_organization_id),
                  isNull(platform_integrations.owned_by_user_id),
                  eq(
                    agent_configs.owned_by_organization_id,
                    platform_integrations.owned_by_organization_id
                  )
                ),
                and(
                  isNotNull(platform_integrations.owned_by_user_id),
                  isNull(platform_integrations.owned_by_organization_id),
                  eq(agent_configs.owned_by_user_id, platform_integrations.owned_by_user_id)
                )
              )
            )
          )
          .where(
            and(
              eq(platform_integrations.platform, 'gitlab'),
              eq(platform_integrations.integration_status, 'active'),
              isNull(platform_integrations.suspended_at),
              isNotNull(platform_integrations.platform_account_id),
              sql`NOT (COALESCE(${platform_integrations.metadata}, '{}'::jsonb) ? ${GITLAB_FORGE_GRANT_METADATA_KEY})`,
              lastIntegrationId === null
                ? undefined
                : gt(platform_integrations.id, lastIntegrationId)
            )
          )
          .orderBy(asc(platform_integrations.id))
          .limit(limit);

        if (candidates.length === 0) {
          reachedEndOfTable = true;
          break;
        }

        const cooledDownIds = await readCooledDownIntegrationIds(
          redis,
          candidates.map(candidate => candidate.integrationId)
        );
        let completedPage = true;

        for (const candidate of candidates) {
          if (
            Date.now() >= deadlineMs ||
            controller.signal.aborted ||
            summary.scanned >= MAX_SCANNED_PER_TICK ||
            summary.enrolled >= MAX_ENROLLED_PER_TICK ||
            dbRowsVisited >= MAX_DB_ROWS_PER_TICK
          ) {
            completedPage = false;
            break;
          }
          dbRowsVisited += 1;
          lastIntegrationId = candidate.integrationId;

          if (cooledDownIds.has(candidate.integrationId)) {
            continue;
          }

          summary.scanned += 1;

          let owner: AgentConfigOwner;
          if (candidate.ownedByOrganizationId !== null && candidate.ownedByUserId === null) {
            owner = { type: 'org', id: candidate.ownedByOrganizationId };
          } else if (candidate.ownedByUserId !== null && candidate.ownedByOrganizationId === null) {
            owner = { type: 'user', id: candidate.ownedByUserId };
          } else {
            summary.skipped += 1;
            await setIntegrationCooldown(
              redis,
              candidate.integrationId,
              NON_RETRYABLE_COOLDOWN_SECONDS,
              'invalid_owner'
            );
            continue;
          }

          if (configSelectedGitLabProjectIds(candidate.config).length === 0) {
            summary.skipped += 1;
            await setIntegrationCooldown(
              redis,
              candidate.integrationId,
              NON_RETRYABLE_COOLDOWN_SECONDS,
              'empty_selection'
            );
            continue;
          }

          const primary = await readPrimaryCredentialSnapshot(
            candidate.integrationId,
            candidate.integrationType
          );
          if (primary === null) {
            summary.skipped += 1;
            await setIntegrationCooldown(
              redis,
              candidate.integrationId,
              NON_RETRYABLE_COOLDOWN_SECONDS,
              'missing_credential'
            );
            continue;
          }

          let userId: string | null;
          if (owner.type === 'user') {
            if (primary.authorizedByUserId !== null && primary.authorizedByUserId !== owner.id) {
              summary.skipped += 1;
              await setIntegrationCooldown(
                redis,
                candidate.integrationId,
                NON_RETRYABLE_COOLDOWN_SECONDS,
                'owner_mismatch'
              );
              continue;
            }
            userId = owner.id;
          } else {
            userId = primary.authorizedByUserId ?? candidate.createdByUserId;
          }
          if (!userId) {
            summary.skipped += 1;
            await setIntegrationCooldown(
              redis,
              candidate.integrationId,
              NON_RETRYABLE_COOLDOWN_SECONDS,
              'missing_subject'
            );
            continue;
          }

          const authorizedAt = normalizeIsoDatetime(primary.authorizedAt);
          if (authorizedAt === null) {
            summary.skipped += 1;
            await setIntegrationCooldown(
              redis,
              candidate.integrationId,
              NON_RETRYABLE_COOLDOWN_SECONDS,
              'invalid_authorized_at'
            );
            continue;
          }

          const subjectUserId = userId;
          let grantDenialReason: 'subject_not_found' | undefined;

          try {
            const outcome = await enrollSelectedGitLabProjects(
              owner,
              subjectUserId,
              undefined,
              undefined,
              async request => {
                const attemptIdempotencyKey = gitlabForgeGrantMigrationIdempotencyKey(
                  candidate.integrationId,
                  randomUUID()
                );
                const creation = await migrateGitLabForgeGrant({
                  integrationId: candidate.integrationId,
                  userId: subjectUserId,
                  scopes: request.scopes,
                  ...(request.org === undefined ? {} : { org: request.org }),
                  authorizedAt,
                  idempotencyKey: attemptIdempotencyKey,
                  signal: controller.signal,
                  redis,
                });
                if (creation.kind === 'denied' && creation.reason === 'subject_not_found') {
                  grantDenialReason = 'subject_not_found';
                }
                return creation;
              },
              {
                expectedConnection: {
                  integrationId: candidate.integrationId,
                  credentialTable: primary.credentialTable,
                  credentialId: primary.credentialId,
                  credentialVersion: primary.credentialVersion,
                  allowTombstone: false,
                },
                signal: controller.signal,
                throwOnEnrollmentFailure: false,
                onAbandonedGrant: async grantId => {
                  const bindingState = await readGitLabForgeGrantBindingState(
                    candidate.integrationId,
                    grantId
                  );
                  if (bindingState === 'bound') {
                    logExceptInTest(
                      JSON.stringify({
                        event: 'gitlab_forge_grant_backfill.revoke_skipped_bound',
                        integrationId: candidate.integrationId,
                      })
                    );
                    return;
                  }
                  const intent: PendingGitLabForgeGrantRevoke = {
                    kind: 'grant_id',
                    integrationId: candidate.integrationId,
                    userId: subjectUserId,
                    grantId,
                  };
                  if (bindingState === 'unknown') {
                    await enqueuePendingRevoke(redis, intent);
                    return;
                  }
                  const confirmed = await revokeMigratedGitLabForgeGrant(intent);
                  if (!confirmed) {
                    await enqueuePendingRevoke(redis, intent);
                  }
                },
              }
            );

            if (outcome === 'enrolled') {
              summary.enrolled += 1;
            } else if (outcome === 'unavailable' || outcome === 'aborted') {
              summary.unavailable += 1;
              await setIntegrationCooldown(
                redis,
                candidate.integrationId,
                RETRYABLE_COOLDOWN_SECONDS,
                outcome
              );
            } else if (outcome === 'denied' && grantDenialReason === 'subject_not_found') {
              summary.skipped += 1;
              await setIntegrationCooldown(
                redis,
                candidate.integrationId,
                SUBJECT_NOT_FOUND_COOLDOWN_SECONDS,
                'subject_not_found'
              );
            } else if (outcome === 'connection_changed') {
              summary.skipped += 1;
              await setIntegrationCooldown(
                redis,
                candidate.integrationId,
                RETRYABLE_COOLDOWN_SECONDS,
                'connection_changed'
              );
            } else {
              summary.skipped += 1;
              await setIntegrationCooldown(
                redis,
                candidate.integrationId,
                NON_RETRYABLE_COOLDOWN_SECONDS,
                outcome
              );
            }
          } catch (error) {
            if (isPermanentGitLabProviderRefusal(error)) {
              summary.skipped += 1;
              await setIntegrationCooldown(
                redis,
                candidate.integrationId,
                NON_RETRYABLE_COOLDOWN_SECONDS,
                'provider_refusal'
              );
            } else {
              summary.unavailable += 1;
              await setIntegrationCooldown(
                redis,
                candidate.integrationId,
                RETRYABLE_COOLDOWN_SECONDS,
                'provider_error'
              );
            }
            logExceptInTest(
              JSON.stringify({
                event: 'gitlab_forge_grant_backfill.enrollment_failed',
                integrationId: candidate.integrationId,
                errorName: sanitizedExceptionName(error),
              })
            );
          }
        }

        if (completedPage && candidates.length < limit) {
          reachedEndOfTable = true;
          break;
        }
      }

      await checkpointScanCursor(redis, {
        previous: initialCursor,
        lastIntegrationId,
        reachedEndOfTable,
      });
    } finally {
      clearTimeout(timeout);
    }
  } finally {
    if (lockRedis !== null) {
      await lockRedis
        .eval(RELEASE_LOCK_SCRIPT, [GITLAB_FORGE_GRANT_BACKFILL_LOCK_KEY], [lockToken])
        .catch(() => undefined);
    }
    localRunInFlight = false;
  }

  return summary;
}
