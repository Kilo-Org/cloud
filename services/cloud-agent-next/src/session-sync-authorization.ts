import { WorkerEntrypoint } from 'cloudflare:workers';
import { stubRetryForDeadline, withCallScope, withTimeout } from '@kilocode/worker-utils';
import {
  cloudAgentRunnerAuthorizationSchema,
  cloudAgentSyncAuthorizationSchema,
  type CloudAgentRunnerAuthorization,
  type CloudAgentSyncAuthorization,
} from '@kilocode/worker-utils/cloud-agent-session-sync';
import { cli_sessions_v2, cloud_agent_worktrees } from '@kilocode/db/schema';
import { and, desc, eq, inArray, isNull, sql } from 'drizzle-orm';
import { z } from 'zod';
import { getPgDb } from './db/pg.js';
import { readRuntimeCredentialProxyGrant } from './sandbox-session/session-rpc.js';
import { getSandboxSessionStub } from './sandbox-session/session-stub.js';
import { verifyRuntimeCredentialProxyHandle } from './runtime-credential-proxy.js';
import { parseRuntimeProxyOriginProof } from './runtime-credential-proxy-origin.js';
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

const PRESENCE_RUNNER_GRANT_METHOD = 'resolvePresenceRunnerGrant';

/** workerd rejects a call to a method the RPC receiver's version does not have. */
function isRpcMethodUnavailable(error: unknown, method: string): boolean {
  return (
    error instanceof Error &&
    error.message.includes('does not implement the method') &&
    error.message.includes(method)
  );
}

/** A receiver that predates the method is a rolling-deploy condition, not a fault. */
class PresenceRunnerGrantUnavailableError extends Error {
  constructor() {
    super('Presence runner grant RPC is not available on the receiver');
    this.name = 'PresenceRunnerGrantUnavailableError';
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
          const deadlineAt = Date.now() + 4_000;
          const credential = await withCallScope({ deadlineAt }, () =>
            getSandboxSessionStub(this.env, claims.userId, claims.sessionId, {
              retry: stubRetryForDeadline(deadlineAt),
            }).resolvePresenceRunnerGrant(handle, originProof)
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
      if (isRpcMethodUnavailable(error, PRESENCE_RUNNER_GRANT_METHOD)) {
        // The caller answers 503 and retries, so a receiver that updates during the deploy
        // recovers without a permanent denial. Count the skew apart from real dependency faults.
        console.warn({
          event: 'session_sync_runner_authorization_skew',
          code: 'presence_runner_grant_rpc_unimplemented',
        });
        throw new PresenceRunnerGrantUnavailableError();
      }
      console.warn({
        event: 'session_sync_runner_authorization_failed',
        reason: 'dependency_failure',
      });
      throw error;
    }
  }

  async authorizeUpload(input: unknown): Promise<CloudAgentSyncAuthorization | null> {
    return withTimeout(
      this.#resolveUpload(input),
      4_500,
      'Cloud Agent upload authorization timed out'
    );
  }

  async #resolveUpload(input: unknown): Promise<CloudAgentSyncAuthorization | null> {
    const deadlineAt = Date.now() + 4_000;
    const parsed = requestSchema.safeParse(input);
    if (!parsed.success) return null;
    const { handle, sessionID } = parsed.data;
    const originProof = parseRuntimeProxyOriginProof(parsed.data.originProof);
    const claims = await verifyRuntimeCredentialProxyHandle(this.env, handle, this.ctx);
    if (!claims) return null;
    const credential = await withCallScope({ deadlineAt }, () =>
      // The token is not forwarded: this reads only the grant's identity.
      readRuntimeCredentialProxyGrant(
        getSandboxSessionStub(this.env, claims.userId, claims.sessionId, {
          retry: stubRetryForDeadline(deadlineAt),
        }),
        handle,
        originProof,
        'ingest-binding',
        false,
        // The uploaded session may be a sibling root of the handle's own chat; the Session DO
        // reads that session's own lease for the verified incarnation. Only a named upload
        // carries the upload intent: an identity exchange has no transcript to write and must
        // not depend on the lease, just as legacy ingest and root export do not.
        sessionID,
        ...(sessionID === undefined ? [] : (['session-sync'] as const))
      )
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
      // Foreign-owner proof first: a workspace or legacy row that names the uploaded session for
      // another user denies before any runtime lineage runs.
      const [workspace] = await db
        .select({
          userId: cloud_agent_worktrees.kilo_user_id,
          organizationId: cloud_agent_worktrees.organization_id,
        })
        .from(cloud_agent_worktrees)
        .where(
          sql`EXISTS (
            SELECT 1 FROM jsonb_array_elements(${cloud_agent_worktrees.session_manifest}) AS entry
            WHERE entry->>'sessionId' = ${sessionID}
          )`
        )
        .limit(1);
      if (
        workspace !== undefined &&
        (workspace.userId !== claims.userId ||
          workspace.organizationId !== (credential.organizationId ?? null))
      ) {
        return null;
      }
      const [owner] = await db
        .select({ userId: cli_sessions_v2.kilo_user_id })
        .from(cli_sessions_v2)
        .where(eq(cli_sessions_v2.session_id, sessionID))
        .orderBy(desc(eq(cli_sessions_v2.kilo_user_id, claims.userId)))
        .limit(1);
      if (owner && owner.userId !== claims.userId) return null;

      // Every verified root of this credential: the handle's own root first, then each active
      // scope member with the Cloud Agent session that owns its native lineage. One root may be a
      // standalone session with no workspace manifest, and a sibling chat may hold the ancestry,
      // so all of them are tried under the same deadline.
      const rootPairs = [
        ...new Map(
          [
            { kiloSessionId: claims.kiloSessionId, cloudAgentSessionId: claims.sessionId },
            ...(credential.scopeView?.memberRoots ?? []),
          ].map(root => [`${root.kiloSessionId}\u0000${root.cloudAgentSessionId}`, root])
        ).values(),
      ];
      let owned = false;
      for (const root of rootPairs) {
        if (Date.now() >= deadlineAt) throw new Error('Native session ownership lookup timed out');
        owned = await withCallScope({ deadlineAt }, () =>
          getSandboxSessionStub(this.env, claims.userId, root.cloudAgentSessionId, {
            retry: stubRetryForDeadline(deadlineAt),
          }).hasSessionSyncDescendant(root.kiloSessionId, sessionID)
        );
        if (owned) break;
      }

      // A child session is not a manifest member: its retired row is the only record of the
      // lineage, so it is the last source of ancestry for a scope member without a scope view.
      if (!owned) {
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
        for (const row of rows) {
          if (Date.now() >= deadlineAt)
            throw new Error('Native session ownership lookup timed out');
          const cloudSessionId = row.sessionId;
          if (!cloudSessionId) continue;
          owned = await withCallScope({ deadlineAt }, () =>
            getSandboxSessionStub(this.env, claims.userId, cloudSessionId, {
              retry: stubRetryForDeadline(deadlineAt),
            }).hasSessionSyncDescendant(row.rootId, sessionID)
          );
          if (owned) break;
        }
      }
      // Native capture can arrive before the wrapper's ancestry event. Do not discard pending uploads.
      if (!owned) throw new Error('Native session ownership is not available');
    }
    // A hosted session accepts no write without both the authenticated allocation and the
    // producer epoch committed for exactly this runtime incarnation. The epoch fences writes that
    // were already admitted when a wrapper restarts inside the same allocation.
    const hostedProducer = credential.hostedProducer;
    return cloudAgentSyncAuthorizationSchema.parse({
      userID: claims.userId,
      ...(credential.organizationId ? { organizationID: credential.organizationId } : {}),
      expiresAt: claims.exp * 1000,
      ...(hostedProducer === undefined
        ? {}
        : {
            allocationID: hostedProducer.allocationID,
            producerEpoch: hostedProducer.producerEpoch,
          }),
    });
  }
}
