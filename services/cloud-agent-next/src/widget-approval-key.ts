import { deriveApprovalKey } from '@kilocode/app-shared/approval-key';
import type { AccessibleCloudAgentSession } from '@kilocode/worker-utils/cloud-agent-session-access';
import * as z from 'zod';
import {
  sessionIdSchema as kiloSessionIdSchema,
  sessionLiveText,
  SESSION_LIVE_COMMAND_LIMIT,
} from '@kilocode/session-ingest-contracts';
import { sessionIdSchema } from './router/schemas.js';
import { requireCurrentSessionAccess, resolveCurrentSessionsAccess } from './session-access.js';
import { isControlSession } from './session-identity.js';
import { getSandboxSessionStub } from './sandbox-session/session-stub.js';
import { logger } from './logger.js';
import type { Env } from './types.js';

/**
 * The Home widget's internal identity read: the trusted web backend names the
 * row it is about to show (user, organization scope, Kilo session, cloud
 * session) and receives only a SHA-256 binding of the oldest pending
 * permission, plus that request's command as one trimmed line (the session
 * card shows it, so the raw string leaves only cut to
 * `SESSION_LIVE_COMMAND_LIMIT`). Raw permission ids, prompts and patterns never
 * leave the Worker. The key grants nothing: every approval re-reads the live
 * request.
 */
export const widgetApprovalKeyRequestSchema = z
  .object({
    userId: z.string().min(1),
    organizationId: z.string().min(1).nullable(),
    kiloSessionId: kiloSessionIdSchema,
    cloudAgentSessionId: sessionIdSchema,
  })
  .strict();

export type WidgetApprovalKeyRequest = z.infer<typeof widgetApprovalKeyRequestSchema>;

/** The most sessions one batched approval-key request may name. */
export const WIDGET_APPROVAL_KEY_BATCH_LIMIT = 100;

const widgetApprovalKeyTargetSchema = z
  .object({
    kiloSessionId: kiloSessionIdSchema,
    cloudAgentSessionId: sessionIdSchema,
  })
  .strict();

/**
 * The Home widget's batched internal identity read: one user and organization
 * scope for every followed session card in a page. Each target is paired with
 * its own Kilo session id.
 */
export const widgetApprovalKeysRequestSchema = z
  .object({
    userId: z.string().min(1),
    organizationId: z.string().min(1).nullable(),
    sessions: z.array(widgetApprovalKeyTargetSchema).min(1).max(WIDGET_APPROVAL_KEY_BATCH_LIMIT),
  })
  .strict();

export type WidgetApprovalKeysRequest = z.infer<typeof widgetApprovalKeysRequestSchema>;

/** The identity and command the read returns; both are null when nothing waits. */
export type WidgetApproval = { approvalKey: string | null; command: string | null };

function noApproval(): WidgetApproval {
  return { approvalKey: null, command: null };
}

const pendingPermissionsSchema = z.object({ permissions: z.array(z.unknown()) });

/** SHA-256 hex of `JSON.stringify([kiloSessionId, permissionId])`, the shared binding. */
export function widgetApprovalKey(kiloSessionId: string, permissionId: string): Promise<string> {
  return deriveApprovalKey(kiloSessionId, permissionId);
}

/** The oldest pending permission: the DO keeps permissions in arrival order. */
function oldestPermission(permissions: readonly unknown[]): {
  id: string;
  command: string | null;
} | null {
  for (const permission of permissions) {
    if (typeof permission !== 'object' || permission === null || !('id' in permission)) continue;
    const id = permission.id;
    if (typeof id !== 'string' || id.length === 0) continue;
    const metadata = 'metadata' in permission ? permission.metadata : null;
    const rawCommand =
      typeof metadata === 'object' && metadata !== null && 'command' in metadata
        ? metadata.command
        : null;
    return { id, command: sessionLiveText(rawCommand, SESSION_LIVE_COMMAND_LIMIT) };
  }
  return null;
}

/**
 * Read the oldest pending permission from one control-plane Session DO. The DO
 * keeps its pending set in memory/storage, so no sandbox is woken. A legacy
 * `agent_*` session keeps its pending set only in its live wrapper and never
 * reaches this read.
 */
async function readSessionPendingApproval(
  env: Pick<Env, 'HYPERDRIVE' | 'SANDBOX_SESSION'>,
  userId: string,
  kiloSessionId: string,
  cloudAgentSessionId: string
): Promise<WidgetApproval> {
  const pending = pendingPermissionsSchema.parse(
    await Promise.resolve(
      getSandboxSessionStub(env, userId, cloudAgentSessionId).getPendingInteractions()
    )
  );
  const permission = oldestPermission(pending.permissions);
  if (permission === null) return noApproval();
  return {
    approvalKey: await widgetApprovalKey(kiloSessionId, permission.id),
    command: permission.command,
  };
}

function logSessionApprovalReadFailure(error: unknown): void {
  logger
    .withFields({ errorName: error instanceof Error ? error.name : 'unknown' })
    .warn('/internal/widgets/approval-keys: session approval read failed');
}

/**
 * Resolve the approval key and command for one owned session. Ownership (user,
 * exact organization scope with live membership, and the Kilo/cloud session
 * pairing) is enforced by `requireCurrentSessionAccess`, which throws FORBIDDEN
 * on any mismatch. Only the control-plane Session DO is read: its pending set
 * lives in DO memory/storage, so no sandbox is woken. A legacy `agent_*`
 * session keeps its pending set only in its live wrapper, so it yields no
 * identity here.
 */
export async function readWidgetApprovalKey(
  env: Pick<Env, 'HYPERDRIVE' | 'SANDBOX_SESSION'>,
  request: WidgetApprovalKeyRequest
): Promise<WidgetApproval> {
  if (!isControlSession(request.cloudAgentSessionId)) return noApproval();
  await requireCurrentSessionAccess({
    env,
    kiloUserId: request.userId,
    cloudAgentSessionId: request.cloudAgentSessionId,
    expectedOrganizationId: request.organizationId,
    expectedKiloSessionId: request.kiloSessionId,
  });
  return readSessionPendingApproval(
    env,
    request.userId,
    request.kiloSessionId,
    request.cloudAgentSessionId
  );
}

/**
 * Resolve approval identities for a page of owned sessions in one access read.
 * Every target is checked against the same user, exact organization scope with
 * live membership, and exact Kilo/cloud session pairing; inaccessible, paired
 * to another Kilo session, or non-control targets yield null fields without
 * touching a Session DO. Authorized reads are deduplicated by cloud session id
 * and run in parallel. A Session DO failure drops only that session's identity
 * (logged by error name only); a transient access-lookup failure propagates so
 * the caller can answer 503 instead of mistaking it for no pending request.
 */
export async function readWidgetApprovalKeys(
  env: Pick<Env, 'HYPERDRIVE' | 'SANDBOX_SESSION'>,
  request: WidgetApprovalKeysRequest
): Promise<WidgetApproval[]> {
  const controlSessions = request.sessions.filter(entry =>
    isControlSession(entry.cloudAgentSessionId)
  );
  const accessible: Map<string, AccessibleCloudAgentSession> =
    controlSessions.length === 0
      ? new Map<string, AccessibleCloudAgentSession>()
      : await resolveCurrentSessionsAccess({
          env,
          kiloUserId: request.userId,
          cloudAgentSessionIds: [
            ...new Set(controlSessions.map(entry => entry.cloudAgentSessionId)),
          ],
          expectedOrganizationId: request.organizationId,
        });

  const pendingByCloudSession = new Map<string, Promise<WidgetApproval>>();
  const resolutions: Promise<WidgetApproval>[] = request.sessions.map(entry => {
    if (!isControlSession(entry.cloudAgentSessionId)) return Promise.resolve(noApproval());
    const access = accessible.get(entry.cloudAgentSessionId);
    if (access === undefined || access.kiloSessionId !== entry.kiloSessionId) {
      return Promise.resolve(noApproval());
    }
    let pending = pendingByCloudSession.get(entry.cloudAgentSessionId);
    if (pending === undefined) {
      pending = readSessionPendingApproval(
        env,
        request.userId,
        entry.kiloSessionId,
        entry.cloudAgentSessionId
      ).catch(error => {
        logSessionApprovalReadFailure(error);
        return noApproval();
      });
      pendingByCloudSession.set(entry.cloudAgentSessionId, pending);
    }
    return pending;
  });

  return await Promise.all(resolutions);
}
