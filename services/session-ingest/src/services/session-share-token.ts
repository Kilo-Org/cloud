import { jwtVerify, SignJWT } from 'jose';
import { and, eq, inArray, isNotNull, isNull, sql } from 'drizzle-orm';
import { getWorkerDb, type WorkerDb } from '@kilocode/db/client';
import {
  cli_session_retirements,
  cli_sessions_v2,
  kilocode_users,
  operation_ledgers,
  organization_memberships,
  organizations,
  shared_cloud_agent_sessions,
} from '@kilocode/db/schema';
import {
  getSessionShareExpiresAt,
  sessionIdSchema,
  sessionShareDurationSchema,
  sessionShareOptionsSchema,
  sessionTitleSchema,
  type SessionShareOptions,
} from '@kilocode/session-ingest-contracts';
import {
  activeOrganizationAccessSql,
  activeOrganizationJoinCondition,
  organizationMembershipJoinCondition,
  parentOrganizationJoinCondition,
  parentOrganizationMembershipJoinCondition,
  parentOrganizationsTable,
  parentOrganizationMembershipsTable,
  personalOrInheritedOrganizationCondition,
} from '@kilocode/worker-utils';
import { z } from 'zod';
import type { SecretsExecutionContext } from '@kilocode/secrets-client';

import type { Env } from '../env';
import { readSessionIngestSecret, type SessionIngestSecretsEnv } from '../secrets';
import { findHostedSessionRepository } from './worktree-session-manifest';
import { readHostedShareTitle } from './hosted-share';

export const SESSION_SHARE_TOKEN_ISSUER = 'kilo-session-ingest';
export const SESSION_SHARE_TOKEN_AUDIENCE = 'kilo-session-share';
export const SESSION_SHARE_TOKEN_VERSION = 2;

const integerSecondsSchema = z.number().int().nonnegative().refine(Number.isSafeInteger);
const integerMillisecondsSchema = z.number().int().nonnegative().refine(Number.isSafeInteger);

const commonClaims = {
  iss: z.literal(SESSION_SHARE_TOKEN_ISSUER),
  aud: z.literal(SESSION_SHARE_TOKEN_AUDIENCE),
  sub: sessionIdSchema,
  jti: z.uuid(),
  iat: integerSecondsSchema,
};

// Original links remain permanent live shares, subject to the current generation.
const legacySessionShareTokenPayloadSchema = z
  .object({ ...commonClaims, version: z.literal(1) })
  .strict();

const currentSessionShareTokenPayloadSchema = z
  .object({
    ...commonClaims,
    version: z.literal(SESSION_SHARE_TOKEN_VERSION),
    duration: sessionShareDurationSchema,
    include_new_messages: z.boolean(),
    exp: integerSecondsSchema.optional(),
    shared_at: integerMillisecondsSchema,
    personal_only: z.literal(true).optional(),
    /** The Session Sync entity revision a frozen hosted share publishes up to. */
    sync_revision: z.number().int().nonnegative().optional(),
    /** The title the share showed when it was frozen; a later rename never reaches it. */
    frozen_title: sessionTitleSchema.optional(),
    /** A hosted publication this generation created, as opposed to a pre-cutover link. */
    native_publication: z.literal(true).optional(),
  })
  .strict()
  .refine(
    payload => {
      const expiresAt = getSessionShareExpiresAt(payload.duration, payload.iat);
      return expiresAt === null ? payload.exp === undefined : payload.exp === expiresAt;
    },
    {
      message: 'exp must match the selected duration',
    }
  )
  .refine(payload => Math.floor(payload.shared_at / 1000) === payload.iat, {
    message: 'shared_at must match iat',
  });

const sessionShareTokenPayloadSchema = z.discriminatedUnion('version', [
  legacySessionShareTokenPayloadSchema,
  currentSessionShareTokenPayloadSchema,
]);

export type SessionShareTokenPayload = z.infer<typeof sessionShareTokenPayloadSchema>;

export type SessionShareTokenOptions = {
  /** Injectable clock for tests and deterministic callers. */
  now?: () => Date;
};

export type ResolvedSessionShare = {
  sessionId: string;
  publicId: string;
  kiloUserId: string;
  organizationId: string | null;
  title: string | null;
  ownerName: string | null;
  gitUrl: string | null;
  gitBranch: string | null;
  createdAt: string;
  /** When the signed generation was published; null for a permanent version-1 link. */
  sharedAtMs: number | null;
  /** Null exposes current content; otherwise only earlier ingest items are public. */
  contentCutoffMs: number | null;
  /** A Cloud Agent session reads its transcript from Session Sync, not the ingest object. */
  hosted: boolean;
  cloudAgentSessionId: string | null;
  /** A version-1 link is a permanent live share; only version 2 can freeze a publication. */
  includeNewMessages: boolean;
  /** The frozen publication revision; required to read a frozen hosted transcript. */
  syncRevision: number | null;
  /** A hosted publication this generation created; a pre-cutover link is not one. */
  nativePublication: boolean;
};

export type SessionShareTokenEnv = SessionIngestSecretsEnv & {
  SESSION_SHARE_TOKEN_MIN_IAT: string | undefined;
  HYPERDRIVE: Pick<Env['HYPERDRIVE'], 'connectionString'>;
  SESSION_SYNC?: Fetcher;
  WORKER_ENV?: string;
};

/**
 * Revoke every live public generation a deleted session published. A deletion that leaves a
 * backfilled row live would let a revoked or rotated link resolve again once the legacy row is
 * gone, so every deletion transaction that removes session rows calls this.
 */
export async function revokeSessionShareGenerations(
  db: Pick<WorkerDb, 'update'>,
  params: { kiloUserId: string; sessionIds: readonly string[] }
): Promise<void> {
  if (params.sessionIds.length === 0) return;
  await db
    .update(shared_cloud_agent_sessions)
    .set({ revoked_at: sql`now()` })
    .where(
      and(
        eq(shared_cloud_agent_sessions.kilo_user_id, params.kiloUserId),
        inArray(shared_cloud_agent_sessions.session_id, [...params.sessionIds]),
        isNull(shared_cloud_agent_sessions.revoked_at)
      )
    );
}

function getNowMs(options: SessionShareTokenOptions | undefined): number {
  return (options?.now?.() ?? new Date()).getTime();
}

function parseMinimumIat(rawValue: string | undefined): number {
  const value = rawValue ?? '0';
  if (!/^\d+$/.test(value)) {
    throw new Error('SESSION_SHARE_TOKEN_MIN_IAT is misconfigured');
  }

  const parsed = Number(value);
  if (!Number.isSafeInteger(parsed)) {
    throw new Error('SESSION_SHARE_TOKEN_MIN_IAT is misconfigured');
  }

  return parsed;
}

async function getSessionShareSecret(
  env: SessionShareTokenEnv,
  ctx?: SecretsExecutionContext
): Promise<string> {
  const secret = await readSessionIngestSecret(env, 'SESSION_SHARE_JWT_SECRET', ctx);
  if (!secret) {
    throw new Error('SESSION_SHARE_JWT_SECRET is not configured');
  }
  return secret;
}

export async function signSessionShareToken(
  env: SessionShareTokenEnv,
  params: {
    sessionId: string;
    publicId: string;
    personalOnly?: true;
    /** The publication revision of a frozen hosted share. */
    syncRevision?: number;
    /** The effective title when a frozen hosted share is published. */
    frozenTitle?: string;
    /** Marks a hosted publication this generation created. */
    nativePublication?: true;
  } & Partial<SessionShareOptions>,
  options: SessionShareTokenOptions = {},
  ctx?: SecretsExecutionContext
): Promise<string> {
  const secret = await getSessionShareSecret(env, ctx);
  const nowMs = getNowMs(options);
  const issuedAt = Math.floor(nowMs / 1000);
  const shareOptions = sessionShareOptionsSchema.parse({
    duration: params.duration,
    include_new_messages: params.include_new_messages,
  });
  const expiresAt = getSessionShareExpiresAt(shareOptions.duration, issuedAt);
  // The frozen title is display metadata: bound and trim it so it can never bloat the token.
  const frozenTitle =
    params.frozenTitle === undefined ? undefined : params.frozenTitle.trim().slice(0, 200).trim();
  const payload = currentSessionShareTokenPayloadSchema.parse({
    iss: SESSION_SHARE_TOKEN_ISSUER,
    aud: SESSION_SHARE_TOKEN_AUDIENCE,
    iat: issuedAt,
    version: SESSION_SHARE_TOKEN_VERSION,
    sub: params.sessionId,
    jti: params.publicId,
    shared_at: nowMs,
    ...shareOptions,
    ...(params.personalOnly && { personal_only: true }),
    ...(params.syncRevision === undefined ? {} : { sync_revision: params.syncRevision }),
    ...(frozenTitle ? { frozen_title: frozenTitle } : {}),
    ...(params.nativePublication ? { native_publication: true as const } : {}),
    ...(expiresAt === null ? {} : { exp: expiresAt }),
  });

  return new SignJWT(payload)
    .setProtectedHeader({ alg: 'HS256' })
    .sign(new TextEncoder().encode(secret));
}

export async function verifySessionShareToken(
  env: SessionShareTokenEnv,
  token: string,
  options: SessionShareTokenOptions = {},
  ctx?: SecretsExecutionContext
): Promise<SessionShareTokenPayload | null> {
  const secret = await getSessionShareSecret(env, ctx);
  const minimumIat = parseMinimumIat(env.SESSION_SHARE_TOKEN_MIN_IAT);
  const nowMs = getNowMs(options);

  let parsed: SessionShareTokenPayload;
  try {
    const { payload, protectedHeader } = await jwtVerify(token, new TextEncoder().encode(secret), {
      algorithms: ['HS256'],
      issuer: SESSION_SHARE_TOKEN_ISSUER,
      audience: SESSION_SHARE_TOKEN_AUDIENCE,
      currentDate: new Date(nowMs),
    });

    if (protectedHeader.alg !== 'HS256') {
      return null;
    }

    parsed = sessionShareTokenPayloadSchema.parse(payload);
  } catch {
    return null;
  }

  if (parsed.iat < minimumIat) {
    return null;
  }
  return parsed;
}

export async function resolveSessionShareToken(
  env: SessionShareTokenEnv,
  token: string,
  options: SessionShareTokenOptions = {},
  ctx?: SecretsExecutionContext
): Promise<ResolvedSessionShare | null> {
  const payload = await verifySessionShareToken(env, token, options, ctx);
  if (!payload?.jti) {
    return null;
  }

  const db = getWorkerDb(env.HYPERDRIVE.connectionString);
  const rows = await db
    .select({
      sessionId: cli_sessions_v2.session_id,
      kiloUserId: cli_sessions_v2.kilo_user_id,
      organizationId: cli_sessions_v2.organization_id,
      cloudAgentSessionId: cli_sessions_v2.cloud_agent_session_id,
      title: cli_sessions_v2.title,
      ownerName: kilocode_users.google_user_name,
      gitUrl: cli_sessions_v2.git_url,
      gitBranch: cli_sessions_v2.git_branch,
      createdAt: cli_sessions_v2.created_at,
    })
    .from(cli_sessions_v2)
    .leftJoin(kilocode_users, eq(cli_sessions_v2.kilo_user_id, kilocode_users.id))
    .leftJoin(
      organization_memberships,
      organizationMembershipJoinCondition({
        kiloUserId: cli_sessions_v2.kilo_user_id,
        organizationIdColumn: cli_sessions_v2.organization_id,
      })
    )
    .leftJoin(organizations, activeOrganizationJoinCondition(cli_sessions_v2.organization_id))
    .leftJoin(parentOrganizationsTable, parentOrganizationJoinCondition())
    .leftJoin(
      parentOrganizationMembershipsTable,
      parentOrganizationMembershipJoinCondition(cli_sessions_v2.kilo_user_id)
    )
    .where(
      and(
        eq(cli_sessions_v2.session_id, payload.sub),
        isNotNull(cli_sessions_v2.public_id),
        eq(cli_sessions_v2.public_id, payload.jti),
        payload.version === SESSION_SHARE_TOKEN_VERSION && payload.personal_only
          ? isNull(cli_sessions_v2.organization_id)
          : personalOrInheritedOrganizationCondition(cli_sessions_v2.organization_id)
      )
    )
    .limit(1);

  const contentCutoffMs =
    payload.version === 1 || payload.include_new_messages ? null : payload.shared_at;

  // A hosted session shared without a legacy row resolves through the share table. The row is the
  // generation authority: a rotated predecessor is revoked and a revoked link has no live row.
  // Membership is the one live-organization check every org-scoped share applies.
  let shareRow: {
    sessionId: string;
    kiloUserId: string;
    organizationId: string | null;
    cloudAgentSessionId: string | null;
    ownerName: string | null;
    createdAt: string;
  } | null = null;
  if (rows[0] === undefined) {
    shareRow =
      (
        await db
          .select({
            sessionId: shared_cloud_agent_sessions.session_id,
            kiloUserId: shared_cloud_agent_sessions.kilo_user_id,
            organizationId: shared_cloud_agent_sessions.organization_id,
            cloudAgentSessionId: shared_cloud_agent_sessions.cloud_agent_session_id,
            ownerName: kilocode_users.google_user_name,
            createdAt: shared_cloud_agent_sessions.created_at,
          })
          .from(shared_cloud_agent_sessions)
          .leftJoin(kilocode_users, eq(shared_cloud_agent_sessions.kilo_user_id, kilocode_users.id))
          .where(
            and(
              eq(shared_cloud_agent_sessions.public_id, payload.jti),
              eq(shared_cloud_agent_sessions.session_id, payload.sub),
              isNull(shared_cloud_agent_sessions.revoked_at),
              payload.version === SESSION_SHARE_TOKEN_VERSION && payload.personal_only
                ? isNull(shared_cloud_agent_sessions.organization_id)
                : activeOrganizationAccessSql(
                    shared_cloud_agent_sessions.organization_id,
                    shared_cloud_agent_sessions.kilo_user_id
                  )
            )
          )
          .limit(1)
      )[0] ?? null;
    if (shareRow !== null) {
      // A deleted session's rows are gone, so its retirement or committed hosted-delete record is
      // the only proof that a backfilled row is stale. Revoke it while refusing it, so a deletion
      // cannot revive a link the user already revoked.
      const [retirement] = await db
        .select({ id: cli_session_retirements.session_id })
        .from(cli_session_retirements)
        .where(
          and(
            eq(cli_session_retirements.kilo_user_id, shareRow.kiloUserId),
            eq(cli_session_retirements.session_id, payload.sub)
          )
        )
        .limit(1);
      const [hostedDelete] = await db
        .select({ id: operation_ledgers.id })
        .from(operation_ledgers)
        .where(
          and(
            eq(operation_ledgers.kilo_user_id, shareRow.kiloUserId),
            eq(operation_ledgers.domain, 'session'),
            eq(operation_ledgers.intent, 'delete_hosted_session'),
            eq(operation_ledgers.operation_key, `delete_hosted:${payload.sub}`)
          )
        )
        .limit(1);
      if (retirement !== undefined || hostedDelete !== undefined) {
        await revokeSessionShareGenerations(db, {
          kiloUserId: shareRow.kiloUserId,
          sessionIds: [payload.sub],
        });
        return null;
      }
      // While a legacy generation exists for this chat, it is authoritative. A backfilled share row
      // must never revive a token that generation cleared (unshare) or rotated out. Revoke the stale
      // row while refusing it, so a later request cannot see it as live either.
      const [legacyGeneration] = await db
        .select({ publicId: cli_sessions_v2.public_id })
        .from(cli_sessions_v2)
        .where(
          and(
            eq(cli_sessions_v2.session_id, payload.sub),
            eq(cli_sessions_v2.kilo_user_id, shareRow.kiloUserId)
          )
        )
        .limit(1);
      if (legacyGeneration !== undefined && legacyGeneration.publicId !== payload.jti) {
        await db
          .update(shared_cloud_agent_sessions)
          .set({ revoked_at: sql`now()` })
          .where(
            and(
              eq(shared_cloud_agent_sessions.public_id, payload.jti),
              eq(shared_cloud_agent_sessions.session_id, payload.sub),
              isNull(shared_cloud_agent_sessions.revoked_at)
            )
          );
        return null;
      }
    }
  }
  const row = rows[0] ?? shareRow;
  if (row === null) return null;

  const cloudAgentSessionId = row.cloudAgentSessionId ?? null;
  // A version-1 link is a permanent live share. Only version 2 can freeze a publication.
  const includeNewMessages = payload.version === 1 ? true : payload.include_new_messages;
  const resolved: ResolvedSessionShare = {
    sessionId: row.sessionId,
    publicId: payload.jti,
    kiloUserId: row.kiloUserId,
    organizationId: row.organizationId ?? null,
    title: 'title' in row ? row.title : null,
    ownerName: row.ownerName,
    gitUrl: 'gitUrl' in row ? row.gitUrl : null,
    gitBranch: 'gitBranch' in row ? row.gitBranch : null,
    createdAt: row.createdAt,
    sharedAtMs: payload.version === SESSION_SHARE_TOKEN_VERSION ? payload.shared_at : null,
    contentCutoffMs,
    hosted: cloudAgentSessionId !== null,
    cloudAgentSessionId,
    includeNewMessages,
    syncRevision:
      payload.version === SESSION_SHARE_TOKEN_VERSION ? (payload.sync_revision ?? null) : null,
    nativePublication:
      payload.version === SESSION_SHARE_TOKEN_VERSION && payload.native_publication === true,
  };

  if (cloudAgentSessionId === null) return resolved;

  // A hosted share shows the effective hosted title and repository, never the stale legacy copy.
  // A frozen share uses only the title signed when it was published: a later rename must never
  // reach it, and a publication without a title stays untitled. A live share reads the summary.
  const frozenTitle =
    payload.version === SESSION_SHARE_TOKEN_VERSION ? (payload.frozen_title ?? null) : null;
  const [title, repository] = await Promise.all([
    includeNewMessages
      ? readHostedShareTitle(
          env,
          {
            sessionId: resolved.sessionId,
            userId: resolved.kiloUserId,
            organizationId: row.organizationId ?? null,
          },
          ctx
        )
      : Promise.resolve(frozenTitle),
    findHostedSessionRepository(db, {
      kiloUserId: resolved.kiloUserId,
      cloudAgentSessionId,
    }),
  ]);
  return {
    ...resolved,
    // A frozen hosted share never falls back to a live or legacy title: a publication without a
    // title stays untitled even after a rename.
    title: includeNewMessages ? (title ?? resolved.title) : title,
    gitUrl: repository?.gitUrl ?? resolved.gitUrl,
    gitBranch: repository?.gitBranch ?? resolved.gitBranch,
  };
}
