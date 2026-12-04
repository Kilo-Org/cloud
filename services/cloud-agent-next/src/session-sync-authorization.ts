import { WorkerEntrypoint } from 'cloudflare:workers';
import { withTimeout } from '@kilocode/worker-utils';
import {
  cloudAgentRunnerAuthorizationSchema,
  cloudAgentSyncAuthorizationSchema,
  type CloudAgentRunnerAuthorization,
  type CloudAgentSyncAuthorization,
} from '@kilocode/worker-utils/cloud-agent-session-sync';
import { cli_sessions_v2 } from '@kilocode/db/schema';
import { and, desc, eq, inArray, isNull } from 'drizzle-orm';
import { z } from 'zod';
import { getPgDb } from './db/pg.js';
import { getSandboxSessionStub } from './sandbox-session/session-stub.js';
import { verifyRuntimeCredentialProxyHandle } from './runtime-credential-proxy.js';
import { parseRuntimeProxyOriginProof } from './runtime-credential-proxy-origin.js';
import { withDORetry } from './utils/do-retry.js';
import type { Env } from './types.js';

const requestSchema = z.strictObject({
  handle: z.string().min(1).max(4096),
  originProof: z.string().max(256).optional(),
  sessionID: z
    .string()
    .regex(/^ses_[A-Za-z0-9_-]+$/)
    .max(256)
    .optional(),
});

const runnerRequestSchema = z.strictObject({
  handle: requestSchema.shape.handle,
  originProof: z.string().max(256),
});

const AUTH_STAGE_SAMPLE_RATE = 0.25;

type GrantStage = 'grant_do_start' | 'grant_do_done';
type AuthStage =
  | 'start'
  | 'secret_read_start'
  | 'signature_done'
  | 'db_owner_start'
  | 'db_owner_done'
  | 'db_rows_start'
  | 'db_rows_done'
  | 'descendant_do_start'
  | 'descendant_do_done'
  | 'deadline_fired'
  | 'resolved'
  | 'rejected'
  | 'denied';

function sampleAuthStages() {
  try {
    if (Math.random() >= AUTH_STAGE_SAMPLE_RATE) return;
    const attemptId = crypto.randomUUID();
    const startedAt = Date.now();
    return (...marker: [stage: AuthStage] | [stage: GrantStage, retryOrdinal: number]) => {
      const [stage, retryOrdinal] = marker;
      try {
        console.log({
          event: 'session_sync_auth_stage',
          stage,
          elapsedMs: Date.now() - startedAt,
          attemptId,
          ...(retryOrdinal === undefined ? {} : { retryOrdinal }),
        });
      } catch {
        // Diagnostics must not interfere with authorization or the timeout callback.
      }
    };
  } catch {
    return undefined;
  }
}

/** Binding-only authorization. No human credential or general service secret enters the sandbox. */
export class SessionSyncAuthorization extends WorkerEntrypoint<Env> {
  async authorizePresenceRunner(input: unknown): Promise<CloudAgentRunnerAuthorization | null> {
    const deny = (reason: string) => {
      console.warn({ event: 'session_sync_runner_authorization_denied', reason });
      return null;
    };
    const parsed = runnerRequestSchema.safeParse(input);
    if (!parsed.success) return deny('invalid_request');
    const { handle } = parsed.data;
    const originProof = parseRuntimeProxyOriginProof(parsed.data.originProof);
    if (!originProof) return deny('invalid_proof');
    try {
      return await withTimeout(
        (async () => {
          const claims = await verifyRuntimeCredentialProxyHandle(this.env, handle, this.ctx);
          if (!claims) return deny('invalid_handle');
          const credential = await withDORetry(
            () => getSandboxSessionStub(this.env, claims.userId, claims.sessionId),
            async stub => await stub.resolvePresenceRunnerGrant(handle, originProof),
            'authorizeSessionSyncPresenceRunner',
            {
              maxAttempts: 3,
              baseBackoffMs: 100,
              maxBackoffMs: 500,
              scope: { deadlineAt: Date.now() + 4_000 },
            }
          );
          if (
            !credential ||
            !credential.verifiedAllocationId ||
            credential.userId !== claims.userId
          )
            return deny('grant_not_verified');
          if (claims.exp * 1000 <= Date.now()) return deny('credential_expired');
          return cloudAgentRunnerAuthorizationSchema.parse({
            userID: claims.userId,
            ...(credential.organizationId ? { organizationID: credential.organizationId } : {}),
            expiresAt: claims.exp * 1000,
            instanceID: `hosted-${credential.verifiedAllocationId}`,
          });
        })(),
        4_500,
        'Cloud Agent runner authorization timed out'
      );
    } catch (error) {
      console.warn({
        event: 'session_sync_runner_authorization_failed',
        reason: 'dependency_failure',
      });
      throw error;
    }
  }

  async authorizeUpload(input: unknown): Promise<CloudAgentSyncAuthorization | null> {
    const mark = sampleAuthStages();
    mark?.('start');
    try {
      const result = await withTimeout(
        this.#resolveUpload(input, mark),
        4_500,
        'Cloud Agent upload authorization timed out',
        mark && (() => mark('deadline_fired'))
      );
      mark?.(result === null ? 'denied' : 'resolved');
      return result;
    } catch (error) {
      mark?.('rejected');
      throw error;
    }
  }

  async #resolveUpload(
    input: unknown,
    mark: ReturnType<typeof sampleAuthStages>
  ): Promise<CloudAgentSyncAuthorization | null> {
    const deadlineAt = Date.now() + 4_000;
    const retryConfig = {
      maxAttempts: 3,
      baseBackoffMs: 100,
      maxBackoffMs: 500,
      scope: { deadlineAt },
    };
    const parsed = requestSchema.safeParse(input);
    if (!parsed.success) return null;
    const { handle, sessionID } = parsed.data;
    const originProof = parseRuntimeProxyOriginProof(parsed.data.originProof);
    const claims = await verifyRuntimeCredentialProxyHandle(
      this.env,
      handle,
      this.ctx,
      mark && (() => mark('secret_read_start'))
    );
    mark?.('signature_done');
    if (!claims) return null;
    let grantAttempt = 0;
    const credential = await withDORetry(
      () => getSandboxSessionStub(this.env, claims.userId, claims.sessionId),
      // The token is not forwarded: this reads only the grant's identity.
      async stub => {
        const retryOrdinal = ++grantAttempt;
        mark?.('grant_do_start', retryOrdinal);
        try {
          return await stub.resolveRuntimeCredentialProxyGrant(
            handle,
            originProof,
            'ingest-binding'
          );
        } finally {
          mark?.('grant_do_done', retryOrdinal);
        }
      },
      'resolveSessionSyncUploadAuthorization',
      retryConfig
    );
    if (
      !credential ||
      'type' in credential ||
      credential.runtimeAuthorization.userId !== claims.userId
    ) {
      return null;
    }
    // The handle signature binds its own root; scope members only add roots.
    const roots = [
      ...new Set([claims.kiloSessionId, ...(credential.scopeView?.memberRootKiloSessionIds ?? [])]),
    ];
    if (sessionID !== undefined && !roots.includes(sessionID)) {
      const db = getPgDb(this.env);
      // Stored lineage comes from runtime events, so it cannot claim another user's session.
      // Any user can add a row for a known ID, so a session is foreign only without the caller's row.
      mark?.('db_owner_start');
      const [owner] = await db
        .select({ userId: cli_sessions_v2.kilo_user_id })
        .from(cli_sessions_v2)
        .where(eq(cli_sessions_v2.session_id, sessionID))
        .orderBy(desc(eq(cli_sessions_v2.kilo_user_id, claims.userId)))
        .limit(1);
      mark?.('db_owner_done');
      if (owner && owner.userId !== claims.userId) return null;
      mark?.('db_rows_start');
      const rows = await db
        .select({
          sessionId: cli_sessions_v2.cloud_agent_session_id,
          rootId: cli_sessions_v2.session_id,
        })
        .from(cli_sessions_v2)
        .where(
          and(
            eq(cli_sessions_v2.kilo_user_id, claims.userId),
            inArray(cli_sessions_v2.session_id, roots),
            credential.organizationId
              ? eq(cli_sessions_v2.organization_id, credential.organizationId)
              : isNull(cli_sessions_v2.organization_id)
          )
        );
      mark?.('db_rows_done');
      let owned = false;
      for (const row of rows) {
        if (Date.now() >= deadlineAt) throw new Error('Native session ownership lookup timed out');
        const cloudSessionId = row.sessionId;
        if (!cloudSessionId) continue;
        mark?.('descendant_do_start');
        owned = await withDORetry(
          () => getSandboxSessionStub(this.env, claims.userId, cloudSessionId),
          stub => stub.hasSessionSyncDescendant(row.rootId, sessionID),
          'authorizeSessionSyncDescendant',
          retryConfig
        );
        mark?.('descendant_do_done');
        if (owned) break;
      }
      // Native capture can arrive before the wrapper's ancestry event. Do not discard pending uploads.
      if (!owned) throw new Error('Native session ownership is not available');
    }
    return cloudAgentSyncAuthorizationSchema.parse({
      userID: claims.userId,
      ...(credential.organizationId ? { organizationID: credential.organizationId } : {}),
      expiresAt: claims.exp * 1000,
    });
  }
}
