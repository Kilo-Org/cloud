import * as z from 'zod';
import {
  sessionIdSchema as kiloSessionIdSchema,
  sessionLiveText,
  SESSION_LIVE_COMMAND_LIMIT,
} from '@kilocode/session-ingest-contracts';
import { TRPCError } from '@trpc/server';
import { sessionIdSchema } from './router/schemas.js';
import { requireCurrentSessionAccess, resolveCurrentSessionsAccess } from './session-access.js';
import { isControlSession } from './session-identity.js';
import { getSandboxSessionStub } from './sandbox-session/session-stub.js';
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

// A stored row keeps the cloud session id it was created with, including
// retired pre-control-plane `agent_*` ids; the batch read accepts any stored id
// shape and yields no identity for a non-control session.
const storedCloudAgentSessionIdSchema = z.string().min(1).max(256);

const widgetApprovalKeySessionSchema = z
  .object({
    kiloSessionId: kiloSessionIdSchema,
    cloudAgentSessionId: storedCloudAgentSessionIdSchema,
  })
  .strict();

export const widgetApprovalKeysRequestSchema = z
  .object({
    userId: z.string().min(1),
    organizationId: z.string().min(1).nullable(),
    sessions: z.array(widgetApprovalKeySessionSchema).min(1).max(200),
  })
  .strict();

export type WidgetApprovalKeysRequest = z.infer<typeof widgetApprovalKeysRequestSchema>;

/** The identity and command the read returns; both are null when nothing waits. */
export type WidgetApproval = { approvalKey: string | null; command: string | null };

const pendingPermissionsSchema = z.object({ permissions: z.array(z.unknown()) });

/** SHA-256 hex of `JSON.stringify([kiloSessionId, permissionId])`, the shared binding. */
export async function widgetApprovalKey(
  kiloSessionId: string,
  permissionId: string
): Promise<string> {
  const digest = await crypto.subtle.digest(
    'SHA-256',
    new TextEncoder().encode(JSON.stringify([kiloSessionId, permissionId]))
  );
  return Array.from(new Uint8Array(digest), byte => byte.toString(16).padStart(2, '0')).join('');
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
  if (!isControlSession(request.cloudAgentSessionId)) return { approvalKey: null, command: null };
  await requireCurrentSessionAccess({
    env,
    kiloUserId: request.userId,
    cloudAgentSessionId: request.cloudAgentSessionId,
    expectedOrganizationId: request.organizationId,
    expectedKiloSessionId: request.kiloSessionId,
  });
  const pending = pendingPermissionsSchema.parse(
    await Promise.resolve(
      getSandboxSessionStub(
        env,
        request.userId,
        request.cloudAgentSessionId
      ).getPendingInteractions()
    )
  );
  const permission = oldestPermission(pending.permissions);
  if (permission === null) return { approvalKey: null, command: null };
  return {
    approvalKey: await widgetApprovalKey(request.kiloSessionId, permission.id),
    command: permission.command,
  };
}

/** Concurrent Session DO reads per batch wave, matching `/internal/streams/close`. */
const WIDGET_APPROVAL_SESSION_CONCURRENCY = 8;

/**
 * Batched form of `readWidgetApprovalKey`: one `resolveCurrentSessionsAccess`
 * call enforces user, organization scope and live SSO for every control-plane
 * session, then each session's pairing is checked and its Session DO read runs
 * in waves of eight. Results stay aligned with `request.sessions`; retired
 * `agent_*` sessions yield no identity (their pending set lives only in the
 * wrapper). Any access or pairing refusal rejects with FORBIDDEN before a DO is
 * read; a failed DO read yields no identity for that entry without discarding
 * the other sessions' identities.
 */
export async function readWidgetApprovalKeys(
  env: Pick<Env, 'HYPERDRIVE' | 'SANDBOX_SESSION'>,
  request: WidgetApprovalKeysRequest
): Promise<WidgetApproval[]> {
  const none = (): WidgetApproval => ({ approvalKey: null, command: null });
  const controlSessions = request.sessions
    .map((session, index) => ({ session, index }))
    .filter(({ session }) => isControlSession(session.cloudAgentSessionId));
  if (controlSessions.length === 0) return request.sessions.map(none);

  const accessible = await resolveCurrentSessionsAccess({
    env,
    kiloUserId: request.userId,
    cloudAgentSessionIds: [
      ...new Set(controlSessions.map(({ session }) => session.cloudAgentSessionId)),
    ],
    expectedOrganizationId: request.organizationId,
  });
  for (const { session } of controlSessions) {
    const access = accessible.get(session.cloudAgentSessionId);
    if (access === undefined || access.kiloSessionId !== session.kiloSessionId) {
      throw new TRPCError({ code: 'FORBIDDEN', message: 'Session access denied' });
    }
  }

  const approvals = request.sessions.map(none);
  for (
    let offset = 0;
    offset < controlSessions.length;
    offset += WIDGET_APPROVAL_SESSION_CONCURRENCY
  ) {
    await Promise.all(
      controlSessions
        .slice(offset, offset + WIDGET_APPROVAL_SESSION_CONCURRENCY)
        .map(async ({ session, index }) => {
          try {
            const pending = pendingPermissionsSchema.parse(
              await Promise.resolve(
                getSandboxSessionStub(
                  env,
                  request.userId,
                  session.cloudAgentSessionId
                ).getPendingInteractions()
              )
            );
            const permission = oldestPermission(pending.permissions);
            if (permission === null) return;
            approvals[index] = {
              approvalKey: await widgetApprovalKey(session.kiloSessionId, permission.id),
              command: permission.command,
            };
          } catch {
            // One session's failed DO read or malformed pending set must not
            // discard the identities of the other sessions in the batch.
          }
        })
    );
  }
  return approvals;
}
