import 'server-only';

import { createHash } from 'node:crypto';
import { and, eq, gt, inArray, isNull, lt, lte, notExists, sql } from 'drizzle-orm';
import { z } from 'zod';
import {
  user_github_app_tokens as authorizations,
  user_github_forge_grants as grants,
} from '@kilocode/db/schema';
import {
  GITHUB_USER_TOKEN_SCOPE,
  UTS_WORK_GRANT_REVOKE_PATH,
  UTS_WORK_GRANT_REVOKE_SCOPE,
  type UtsEnvironment,
} from '@kilocode/uts-contracts';
import { db, type DrizzleTransaction } from '@kilocode/web-shared/lib/drizzle';
import { getDeferredRedisClient, type RedisClient } from '@kilocode/web-shared/lib/redis';
import { stsServiceTokenFrom } from '@kilocode/web-shared/lib/sts-service-tokens';
import { utsBrowserSessionServingEnvironment } from '@kilocode/web-shared/lib/uts-bff/browser-session-config';
import { logExceptInTest } from '@kilocode/web-shared/lib/utils.server';
import { createGitForgeGrant, gitForgeUtsConnection } from '../git-forge-grants';

type Consent = { grantId: string; environment: UtsEnvironment };
export type GitHubForgeGrantConsent = () => Promise<Consent | null>;

export function githubForgeGrantConsent(
  headers: Headers | undefined,
  userId: string
): GitHubForgeGrantConsent {
  return async () => {
    const environment = utsBrowserSessionServingEnvironment();
    if (headers !== undefined && environment !== null) {
      const created = await createGitForgeGrant(headers, userId, {
        scopes: [GITHUB_USER_TOKEN_SCOPE],
      });
      if (created.kind === 'created') return { grantId: created.grantId, environment };
      console.warn(
        JSON.stringify({ event: 'github_forge_grant.not_created', reason: created.kind })
      );
    }
    throw new Error('GitHub forge consent unavailable');
  };
}

export async function bindGitHubForgeGrant(
  tx: DrizzleTransaction,
  authorizationId: string,
  generation: string,
  consent: Consent
): Promise<void> {
  await tx.insert(grants).values({
    authorization_id: authorizationId,
    connection_generation: generation,
    grant_id: consent.grantId,
    environment: consent.environment,
    next_retire_attempt_at: sql`'infinity'::timestamptz`,
  });
}

const currentConnection = and(
  eq(authorizations.id, grants.authorization_id),
  eq(authorizations.connection_generation, grants.connection_generation),
  eq(authorizations.github_app_type, 'standard'),
  isNull(authorizations.revoked_at)
);

const retired = () =>
  notExists(db.select({ id: authorizations.id }).from(authorizations).where(currentConnection));

const RETIRE_INFINITY = sql`'infinity'::timestamptz`;
export const STRANDED_GRANT_SWEEP_LIMIT = 100;
const STRANDED_GRANT_SWEEP_CURSOR_KEY_PREFIX = 'github-forge-grant-retirement:cursor:';
const STRANDED_GRANT_SWEEP_CURSOR_TTL_SECONDS = 7 * 24 * 60 * 60;
const STRANDED_GRANT_SWEEP_ROTATION_MS = 60_000;

/**
 * A swept grant is only queued while it is still active and retired, so a concurrent retirement
 * that already queued it or moved it into retry backoff is never reset to `now()`.
 */
export const strandedGrantQueueCondition = (grantIds: string[]) =>
  and(
    inArray(grants.grant_id, grantIds),
    eq(grants.next_retire_attempt_at, RETIRE_INFINITY),
    retired()
  );

/**
 * The partial retirement index only contains queued rows (`< 'infinity'`); the explicit upper
 * bound alongside the due check lets PostgreSQL prove the partial index predicate.
 */
export const githubForgeGrantRetirementDue = () =>
  and(
    lt(grants.next_retire_attempt_at, RETIRE_INFINITY),
    lte(grants.next_retire_attempt_at, sql`now()`)
  );

async function deferredRedis(): Promise<RedisClient | null> {
  try {
    return await getDeferredRedisClient();
  } catch {
    return null;
  }
}

function strandedGrantSweepCursorKey(environment: string): string {
  return `${STRANDED_GRANT_SWEEP_CURSOR_KEY_PREFIX}${environment}`;
}

type StrandedGrantSweepCursorRead =
  | { available: true; cursor: string | null }
  | { available: false };

async function readStrandedGrantSweepCursor(
  redis: RedisClient | null,
  key: string
): Promise<StrandedGrantSweepCursorRead> {
  if (redis === null) return { available: false };
  try {
    const parsed = z.uuid().safeParse(await redis.get<string>(key));
    return { available: true, cursor: parsed.success ? parsed.data : null };
  } catch {
    return { available: false };
  }
}

/**
 * When the persisted Redis cursor is unavailable, derive a deterministic starting point in
 * `grant_id` order from the clock so each sweep starts at a different slice of the primary-key
 * range instead of rescanning the lowest grants forever.
 */
export function strandedGrantSweepRotationCursor(nowMs: number): string {
  const window = Math.floor(nowMs / STRANDED_GRANT_SWEEP_ROTATION_MS);
  const bytes = Buffer.from(
    createHash('sha256').update(`github-forge-grant-sweep:${window}`).digest().subarray(0, 16)
  );
  bytes.writeUInt8((bytes.readUInt8(6) & 0x0f) | 0x40, 6);
  bytes.writeUInt8((bytes.readUInt8(8) & 0x3f) | 0x80, 8);
  const hex = bytes.toString('hex');
  return [
    hex.slice(0, 8),
    hex.slice(8, 12),
    hex.slice(12, 16),
    hex.slice(16, 20),
    hex.slice(20),
  ].join('-');
}

async function checkpointStrandedGrantSweepCursor(
  redis: RedisClient | null,
  key: string,
  input: { previous: string | null; last: string | null; exhausted: boolean }
): Promise<void> {
  if (redis === null) return;
  try {
    if (input.exhausted) {
      if (input.previous !== null) await redis.del(key);
    } else if (input.last !== null && input.last !== input.previous) {
      await redis.set(key, input.last, { ex: STRANDED_GRANT_SWEEP_CURSOR_TTL_SECONDS });
    }
  } catch {
    logExceptInTest(JSON.stringify({ event: 'github_forge_grant.sweep_cursor_unavailable' }));
  }
}

/**
 * Queue active grants whose authorization is no longer current. Writers from before active
 * grants were bound at `'infinity'` could retire an authorization without queueing its grant, so
 * the cron sweeps a bounded cursor window beside the scoped lookup used after connection changes.
 * Candidates are limited before checking their authorization, so active grants at infinity never
 * make one tick scan the whole table; the Redis cursor resumes on the next tick and wraps at the
 * end so every grant is visited. The cursor expires with the sweep if the cron stops running.
 * When Redis is unavailable, a clock-derived pivot rotates the window on each tick so the lowest
 * live grants cannot pin the sweep to the same rows.
 */
async function queueStrandedGitHubForgeGrants(
  authorizationId: string | undefined,
  environment: string
): Promise<void> {
  if (authorizationId !== undefined) {
    await db
      .update(grants)
      .set({ next_retire_attempt_at: sql`now()` })
      .where(
        and(
          eq(grants.authorization_id, authorizationId),
          eq(grants.next_retire_attempt_at, RETIRE_INFINITY),
          retired()
        )
      );
    return;
  }
  const redis = await deferredRedis();
  const cursorKey = strandedGrantSweepCursorKey(environment);
  const cursorRead = await readStrandedGrantSweepCursor(redis, cursorKey);
  const cursor = cursorRead.available
    ? cursorRead.cursor
    : strandedGrantSweepRotationCursor(Date.now());
  const candidates = await db
    .select({
      grantId: grants.grant_id,
      authorizationId: grants.authorization_id,
      generation: grants.connection_generation,
    })
    .from(grants)
    .where(
      and(
        eq(grants.environment, environment),
        eq(grants.next_retire_attempt_at, RETIRE_INFINITY),
        cursor === null ? undefined : gt(grants.grant_id, cursor)
      )
    )
    .orderBy(grants.grant_id)
    .limit(STRANDED_GRANT_SWEEP_LIMIT);
  const last = candidates.at(-1);
  if (candidates.length > 0) {
    const authorizationIds = [...new Set(candidates.map(row => row.authorizationId))];
    const liveAuthorizations = await db
      .select({
        id: authorizations.id,
        generation: authorizations.connection_generation,
        appType: authorizations.github_app_type,
        revokedAt: authorizations.revoked_at,
      })
      .from(authorizations)
      .where(inArray(authorizations.id, authorizationIds));
    const liveGenerationById = new Map<string, string | null>(
      liveAuthorizations
        .filter(row => row.appType === 'standard' && row.revokedAt === null)
        .map(row => [row.id, row.generation] as const)
    );
    const strandedIds = candidates
      .filter(row => liveGenerationById.get(row.authorizationId) !== row.generation)
      .map(row => row.grantId);
    if (strandedIds.length > 0) {
      await db
        .update(grants)
        .set({ next_retire_attempt_at: sql`now()` })
        .where(strandedGrantQueueCondition(strandedIds));
    }
  }
  await checkpointStrandedGrantSweepCursor(redis, cursorKey, {
    previous: cursorRead.available ? cursorRead.cursor : null,
    last: last?.grantId ?? null,
    exhausted: candidates.length < STRANDED_GRANT_SWEEP_LIMIT,
  });
}

export type GitHubForgeGrantResolution =
  | { kind: 'bound'; grantId: string }
  | { kind: 'unenrolled'; authorizationId: string }
  | { kind: 'refused' }
  | { kind: 'not_connected' };

/**
 * The grant state of the caller's live `standard` GitHub user authorization. A grant row for the
 * connection generation is the binding, whatever its environment: one minted in the other
 * environment is a refusal, never an unenrolled connection, because the binding exists. Only a
 * generation with no grant row at all never enrolled. Rows for retired generations are ignored,
 * so a finished retirement never turns a bound connection into an unenrolled one.
 */
export async function resolveGitHubForgeGrant(
  kiloUserId: string
): Promise<GitHubForgeGrantResolution> {
  const environment = utsBrowserSessionServingEnvironment();
  if (environment === null) throw new Error('GitHub forge issuer is not configured');
  const [row] = await db
    .select({
      authorizationId: authorizations.id,
      grantId: grants.grant_id,
      grantEnvironment: grants.environment,
    })
    .from(authorizations)
    .leftJoin(
      grants,
      and(
        eq(grants.authorization_id, authorizations.id),
        eq(grants.connection_generation, authorizations.connection_generation)
      )
    )
    .where(
      and(
        eq(authorizations.kilo_user_id, kiloUserId),
        eq(authorizations.github_app_type, 'standard'),
        isNull(authorizations.revoked_at)
      )
    )
    .limit(1);
  if (!row) return { kind: 'not_connected' };
  if (row.grantId === null) return { kind: 'unenrolled', authorizationId: row.authorizationId };
  return row.grantEnvironment === environment
    ? { kind: 'bound', grantId: row.grantId }
    : { kind: 'refused' };
}

export async function githubForgeGrantRetirementPending(input: {
  grantId: string;
  generation: string;
  environment: UtsEnvironment;
}): Promise<boolean> {
  const [row] = await db
    .select({ id: grants.grant_id })
    .from(grants)
    .where(
      and(
        eq(grants.grant_id, input.grantId),
        eq(grants.connection_generation, input.generation),
        eq(grants.environment, input.environment),
        retired()
      )
    )
    .limit(1);
  return row !== undefined;
}

/**
 * Queue a minted grant whose identity commit did not bind it. The random authorization and
 * generation never match a live connection, so retirement treats the row as retired. The grant
 * primary key conflict is ignored so a lost commit acknowledgement cannot retire a live binding.
 */
export async function retireAbandonedGitHubForgeGrant(consent: Consent): Promise<void> {
  const abandonedAuthorizationId = crypto.randomUUID();
  try {
    await db
      .insert(grants)
      .values({
        grant_id: consent.grantId,
        authorization_id: abandonedAuthorizationId,
        connection_generation: crypto.randomUUID(),
        environment: consent.environment,
      })
      .onConflictDoNothing({ target: grants.grant_id });
  } catch {
    console.warn('github_forge_grant.abandoned_queue_unavailable');
    return;
  }
  await retireGitHubForgeGrants(abandonedAuthorizationId);
}

/** Retire exact grants after a connection changes; the cron retries rows left by outages. */
export async function retireGitHubForgeGrants(authorizationId?: string): Promise<void> {
  try {
    const connection = await gitForgeUtsConnection();
    if (!connection) throw new Error('GitHub forge issuer is not configured');
    await queueStrandedGitHubForgeGrants(authorizationId, connection.environment);
    const rows = await db
      .select({ grantId: grants.grant_id, generation: grants.connection_generation })
      .from(grants)
      .where(
        and(
          eq(grants.environment, connection.environment),
          authorizationId === undefined ? undefined : eq(grants.authorization_id, authorizationId),
          githubForgeGrantRetirementDue(),
          retired()
        )
      )
      .orderBy(grants.next_retire_attempt_at, grants.grant_id)
      .limit(12);
    if (rows.length === 0) return;
    const credential = await stsServiceTokenFrom(connection.sts, {
      audience: 'uts',
      scope: UTS_WORK_GRANT_REVOKE_SCOPE,
    });
    const url = new URL(UTS_WORK_GRANT_REVOKE_PATH, connection.issuer);
    const outcomes = await Promise.allSettled(
      rows.map(async ({ grantId, generation }) => {
        const response = await fetch(url, {
          method: 'POST',
          cache: 'no-store',
          redirect: 'error',
          headers: { authorization: `Bearer ${credential}`, 'content-type': 'application/json' },
          body: JSON.stringify({
            grant_id: grantId,
            target: `github-user-authorization:${generation}`,
          }),
          signal: AbortSignal.timeout(3_000),
        }).catch(() => null);
        if (response?.status === 204) {
          await db.delete(grants).where(eq(grants.grant_id, grantId));
          return;
        }
        await response?.body?.cancel().catch(() => undefined);
        await db
          .update(grants)
          .set({ next_retire_attempt_at: sql`now() + interval '1 minute'` })
          .where(eq(grants.grant_id, grantId));
        throw new Error('GitHub forge grant retirement not acknowledged');
      })
    );
    if (outcomes.some(outcome => outcome.status === 'rejected')) {
      console.warn('github_forge_grant.retirement_unavailable');
    }
  } catch {
    console.warn('github_forge_grant.retirement_unavailable');
  }
}
