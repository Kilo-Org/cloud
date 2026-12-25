import { and, eq, inArray, isNotNull, notExists, sql } from 'drizzle-orm';
import { alias } from 'drizzle-orm/pg-core';
import {
  cli_session_retirements,
  cli_sessions_v2,
  shared_cloud_agent_sessions,
} from '@kilocode/db/schema';
import type { UserDeletionTaskProgress } from '@kilocode/db/schema-types';
import {
  SESSION_INGEST_PRODUCTION_ORIGIN,
  STS_SESSION_INGEST_ACCOUNT_ERASURE,
  STS_SESSION_SYNC_INTERNAL_CALL,
} from '@kilocode/sts-contracts';
import { SESSION_INGEST_WORKER_URL } from '@kilocode/web-shared/lib/config.server';
import {
  resolveServiceSenderAuth,
  serviceSenderHeaders,
} from '@kilocode/web-shared/lib/service-sender-auth';
import { db } from '@kilocode/web-shared/lib/drizzle';
import { generateBoundedInternalServiceToken } from '@/lib/auth/kilo-token-signing';
import { USER_DELETION_RESOURCE_BATCH_SIZE } from '@kilocode/web-shared/lib/user/deletion-queue/deletion-constants';
import { SESSION_SYNC_PRODUCTION_ORIGIN } from '@kilocode/sts-contracts';
import { SESSION_INGEST_USER_DELETION_AUDIENCE } from '@kilocode/worker-utils/internal-service-token-audiences';
import { SESSION_SYNC_WORKER_URL } from '@/lib/web-config.server';
import { invalidateSharedSessionCache } from '@/lib/session-ingest-client';
import { userIdKeyedAbsenceOutcome } from '@/lib/user/deletion-queue/deletion-subject';
import type {
  DeletionHandlerContext,
  DeletionHandlerOutcome,
} from '@/lib/user/deletion-queue/deletion-types';
import {
  classifyResponse,
  configurationMissing,
  continueIfLowTime,
  deletionFetch,
  incrementProcessed,
  isRecord,
  readJsonUnknown,
  resourceHmac,
  type DeletionHandler,
} from '@/lib/user/deletion-queue/handlers/common';

const childSessions = alias(cli_sessions_v2, 'cli_sessions_v2_child');
const SESSION_SYNC_ERASURE_ACCEPTED = 'session-sync:accepted';

/**
 * The credential of Session Sync's `POST /internal/users/:userID/erase`. The route admits only a
 * `session-sync:internal.call` STS token in every environment, so this sender always resolves
 * `sts`: production mints from production STS for its own origin only, and a local development run
 * from the loopback STS to the loopback Worker. A token never follows a redirect.
 */
async function loadLeafSessions(userId: string) {
  return db
    .select({ session_id: cli_sessions_v2.session_id })
    .from(cli_sessions_v2)
    .where(
      and(
        eq(cli_sessions_v2.kilo_user_id, userId),
        notExists(
          db
            .select({ one: sql`1` })
            .from(childSessions)
            .where(
              and(
                eq(childSessions.parent_session_id, cli_sessions_v2.session_id),
                eq(childSessions.kilo_user_id, userId)
              )
            )
        )
      )
    )
    .orderBy(cli_sessions_v2.session_id)
    .limit(USER_DELETION_RESOURCE_BATCH_SIZE);
}

async function clearBatchPublicShares(userId: string, sessionIds: string[]) {
  await db.transaction(async tx => {
    await tx
      .update(cli_sessions_v2)
      .set({ public_id: null })
      .where(
        and(
          eq(cli_sessions_v2.kilo_user_id, userId),
          inArray(cli_sessions_v2.session_id, sessionIds),
          isNotNull(cli_sessions_v2.public_id)
        )
      );
    await tx
      .delete(shared_cloud_agent_sessions)
      .where(
        and(
          eq(shared_cloud_agent_sessions.kilo_user_id, userId),
          inArray(shared_cloud_agent_sessions.session_id, sessionIds)
        )
      );
  });
}

async function findExistingSessions(userId: string, sessionIds: string[]): Promise<Set<string>> {
  if (sessionIds.length === 0) return new Set();
  const rows = await db
    .select({ session_id: cli_sessions_v2.session_id })
    .from(cli_sessions_v2)
    .where(
      and(eq(cli_sessions_v2.kilo_user_id, userId), inArray(cli_sessions_v2.session_id, sessionIds))
    );
  return new Set(rows.map(row => row.session_id));
}

async function anySessionExists(userId: string): Promise<boolean> {
  const [row] = await db
    .select({ session_id: cli_sessions_v2.session_id })
    .from(cli_sessions_v2)
    .where(eq(cli_sessions_v2.kilo_user_id, userId))
    .limit(1);
  return Boolean(row);
}

type LeafDeleteResult =
  | { kind: 'deleted' }
  | { kind: 'conflict' }
  | { kind: 'worktree_deleting' }
  | { kind: 'failed'; outcome: DeletionHandlerOutcome };

type LeafHttpResult =
  | { kind: 'conflict' }
  | { kind: 'worktree_deleting' }
  | { kind: 'failed'; outcome: DeletionHandlerOutcome }
  | { kind: 'verify'; sessionId: string; response: Response };

async function requestLeafDelete(
  context: DeletionHandlerContext,
  credential: Record<string, string>,
  sessionId: string,
  scoped: boolean,
  erasureBaseUrl: string
): Promise<LeafHttpResult> {
  const result = scoped
    ? await deletionFetch(context, `${erasureBaseUrl}/internal/account-erasure/delete-leaf`, {
        method: 'POST',
        redirect: 'error',
        headers: { ...credential, 'Content-Type': 'application/json' },
        body: JSON.stringify({
          requestId: context.requestId,
          claimToken: context.claimToken,
          sessionId,
        }),
      })
    : await deletionFetch(
        context,
        `${erasureBaseUrl}/api/session/${encodeURIComponent(sessionId)}`,
        {
          method: 'DELETE',
          headers: credential,
        }
      );
  if ('outcome' in result) return { kind: 'failed', outcome: result.outcome };

  if (result.response.status === 409) {
    const body = await readJsonUnknown(result.response);
    return isRecord(body) && body.error === 'worktree_deleting'
      ? { kind: 'worktree_deleting' }
      : { kind: 'conflict' };
  }
  if (!result.response.ok && result.response.status !== 404) {
    return { kind: 'failed', outcome: classifyResponse(result.response) };
  }
  return { kind: 'verify', sessionId, response: result.response };
}

async function resolveLeafResult(
  result: LeafHttpResult,
  existingSessions: ReadonlySet<string>
): Promise<LeafDeleteResult> {
  if (result.kind !== 'verify') return result;
  if (existingSessions.has(result.sessionId)) {
    return {
      kind: 'failed',
      outcome: {
        kind: 'needs_attention',
        errorCode: 'session_identity_mismatch',
        resourceHmac: await resourceHmac(result.sessionId),
      },
    };
  }
  if (result.response.status === 404) {
    const body = await readJsonUnknown(result.response);
    if (!isRecord(body) || body.cleanup !== 'done') {
      return {
        kind: 'failed',
        outcome: {
          kind: 'needs_attention',
          errorCode: 'session_cleanup_unconfirmed',
          resourceHmac: await resourceHmac(result.sessionId),
        },
      };
    }
  }
  return { kind: 'deleted' };
}

function withProgress(
  outcome: DeletionHandlerOutcome,
  progress: UserDeletionTaskProgress
): DeletionHandlerOutcome {
  if (outcome.kind === 'not_applicable' || outcome.kind === 'manual_action_required') {
    return outcome;
  }
  return { ...outcome, progress };
}

export const handleCliV2Sessions: DeletionHandler = async ({ request, step, context }) => {
  const absence = userIdKeyedAbsenceOutcome(request);
  if (absence) return absence;
  const userId = request.user_id;
  if (!userId) return { kind: 'needs_attention', errorCode: 'legacy_identity_unresolved' };

  if (!SESSION_INGEST_WORKER_URL || !SESSION_SYNC_WORKER_URL) {
    return configurationMissing();
  }
  const sessionSyncSender = resolveServiceSenderAuth({
    auth: 'sts',
    url: SESSION_SYNC_WORKER_URL,
    productionOrigin: SESSION_SYNC_PRODUCTION_ORIGIN,
    runtime: process.env,
  });
  // The requests must hit one path separator, so a local base drops its trailing slashes.
  const sessionSyncEraseBaseUrl =
    sessionSyncSender.kind === 'sts' && sessionSyncSender.environment === 'production'
      ? SESSION_SYNC_PRODUCTION_ORIGIN
      : SESSION_SYNC_WORKER_URL.replace(/\/+$/, '');
  // A refused switch is a configuration fault like a missing secret, not a transient one: the step
  // needs attention rather than retries.
  if (sessionSyncSender.kind === 'refused') {
    console.error('session sync user erase: invalid sender configuration; request refused', {
      variable: 'session sync user erase sender',
      reason: sessionSyncSender.reason,
    });
    return configurationMissing();
  }
  const leafErasureSender = resolveServiceSenderAuth({
    localSts: true,
    url: SESSION_INGEST_WORKER_URL,
    productionOrigin: SESSION_INGEST_PRODUCTION_ORIGIN,
    runtime: process.env,
  });
  if (leafErasureSender.kind === 'refused') return configurationMissing();
  // The production sender accepts the origin with or without a trailing slash; the requests must
  // still hit one path separator, so production uses the origin constant itself.
  const leafErasureBaseUrl =
    leafErasureSender.kind === 'sts' && leafErasureSender.environment === 'production'
      ? SESSION_INGEST_PRODUCTION_ORIGIN
      : SESSION_INGEST_WORKER_URL.replace(/\/+$/, '');

  let progress = step.progress_json;
  const stop = continueIfLowTime(context, progress);
  if (stop) return stop;

  if (progress.provider_ref !== SESSION_SYNC_ERASURE_ACCEPTED) {
    // No token throws before anything is sent; the runner retries the step.
    const credential = await serviceSenderHeaders({
      sender: sessionSyncSender,
      variable: 'session sync user erase sender',
      label: 'session sync user erase',
      request: STS_SESSION_SYNC_INTERNAL_CALL,
      // Unreachable: the Session Sync erase route admits only STS and has no legacy arm.
      legacyHeaders: async () => ({}),
    });
    const init: RequestInit = { method: 'POST', headers: credential };
    if (sessionSyncSender.kind === 'sts') init.redirect = 'error';
    const result = await deletionFetch(
      context,
      `${sessionSyncEraseBaseUrl}/internal/users/${encodeURIComponent(userId)}/erase`,
      init
    );
    if ('outcome' in result) return withProgress(result.outcome, progress);
    if (result.response.status !== 202) {
      return withProgress(classifyResponse(result.response), progress);
    }

    progress = {
      ...progress,
      provider_ref: SESSION_SYNC_ERASURE_ACCEPTED,
    };
  }

  const scoped = leafErasureSender.kind === 'sts';
  const erasureCredential = {
    sender: leafErasureSender,
    variable: 'SESSION_INGEST_WORKER_URL',
    label: 'session ingest account erasure',
    request: STS_SESSION_INGEST_ACCOUNT_ERASURE,
    legacyHeaders: async () => ({
      Authorization: `Bearer ${await generateBoundedInternalServiceToken(userId, {
        expiresIn: 5 * 60,
        audience: SESSION_INGEST_USER_DELETION_AUDIENCE,
      })}`,
    }),
  };
  let credential = scoped ? undefined : await serviceSenderHeaders(erasureCredential);
  // The share table is the anonymous-share authority, and a hosted workspace
  // share needs no cli_sessions_v2 row. Remove the user's share rows before the
  // leaf loop so a rowless account cannot leave a public link live.
  await db
    .delete(shared_cloud_agent_sessions)
    .where(eq(shared_cloud_agent_sessions.kilo_user_id, userId));
  invalidateSharedSessionCache();
  while (true) {
    const stop = continueIfLowTime(context, progress);
    if (stop) return stop;

    const leaves = await loadLeafSessions(userId);
    if (leaves.length === 0) {
      if (await anySessionExists(userId)) {
        return { kind: 'needs_attention', errorCode: 'cyclic_session_graph', progress };
      }
      const [pendingErase] = await db
        .select({ sessionId: cli_session_retirements.session_id })
        .from(cli_session_retirements)
        .where(
          and(
            eq(cli_session_retirements.kilo_user_id, userId),
            isNotNull(cli_session_retirements.erase_after)
          )
        )
        .limit(1);
      if (pendingErase) return { kind: 'continue', progress };
      return { kind: 'succeeded', progress };
    }

    if (!credential) {
      try {
        credential = await serviceSenderHeaders(erasureCredential);
      } catch {
        return { kind: 'retry', errorCode: 'session_erasure_credential_unavailable', progress };
      }
    }
    const batchCredential = credential;
    const leafSessionIds = leaves.map(leaf => leaf.session_id);
    // Compatibility: the old path DELETEd first. Keep the null-first order so
    // share URLs die even if the later HTTP request fails. The narrow share table
    // is the anonymous-share authority, so the same transaction removes its rows too.
    await clearBatchPublicShares(userId, leafSessionIds);
    invalidateSharedSessionCache();
    const httpResults = await Promise.all(
      leaves.map(leaf =>
        requestLeafDelete(context, batchCredential, leaf.session_id, scoped, leafErasureBaseUrl)
      )
    );
    const verifySessionIds = httpResults.flatMap(result =>
      result.kind === 'verify' ? [result.sessionId] : []
    );
    const existingSessions = await findExistingSessions(userId, verifySessionIds);
    const results = await Promise.all(
      httpResults.map(result => resolveLeafResult(result, existingSessions))
    );

    let firstFailure: DeletionHandlerOutcome | null = null;
    let sawConflict = false;
    let worktreeRefusals = 0;
    for (const result of results) {
      if (result.kind === 'deleted') {
        progress = incrementProcessed(progress);
        continue;
      }
      if (result.kind === 'conflict') {
        sawConflict = true;
        continue;
      }
      if (result.kind === 'worktree_deleting') {
        worktreeRefusals += 1;
        continue;
      }
      if (!firstFailure) firstFailure = result.outcome;
    }

    if (firstFailure) return withProgress(firstFailure, progress);
    // A batch the worktree guard refused entirely made no progress, so it takes
    // the bounded retry path and reaches attention if that deletion stalls.
    if (worktreeRefusals === results.length) {
      return {
        kind: 'retry',
        errorCode: 'session_worktree_deleting',
        httpStatusClass: '4xx',
        progress,
      };
    }
    if (sawConflict || worktreeRefusals > 0) {
      return { kind: 'continue', progress };
    }
  }
};
