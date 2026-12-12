import { getWorkerDb } from '@kilocode/db/client';
import {
  MAX_CLOUD_AGENT_LIVE_STATE_BYTES,
  type CloudAgentLiveStateUpdate,
  type PublishCloudAgentLiveStateRequest,
} from '@kilocode/session-ingest-contracts';
import {
  queryAccessibleCloudAgentSessionWorktree,
  queryRetiringHostedSession,
  resolveWorktreeAccess,
} from '@kilocode/worker-utils/cloud-agent-session-access';
import type { Env } from '../env';
import { getUserConnectionDO } from '../dos/UserConnectionDO';
import type { SessionEventPayload } from '../types/user-connection-protocol';
import { resolveAccessibleKiloSession } from './session-access';

/**
 * The one fan-out of one authorized live-state publication. Every kind is a replacement snapshot
 * or a read trigger, so a replayed or out-of-order frame converges with the bootstrap read instead
 * of duplicating rows; a failed fan-out is recoverable by the caller's next publication and the
 * browser's connect read. Delivery is therefore nonfatal: it is never a reason to fail the producer.
 */

export type LiveStateExecutionContext = { waitUntil(promise: Promise<unknown>): void };

export type LiveStateDelivery = 'published' | 'too_large';

function publishedEvent(
  organizationId: string | null,
  worktreeId: string | null,
  update: CloudAgentLiveStateUpdate
): SessionEventPayload {
  if (update.kind === 'wakeup') {
    return {
      type: 'cloud.wakeup.updated',
      data: { v: 1, cloudAgentSessionId: update.cloudAgentSessionId, organizationId },
    };
  }
  if (update.kind === 'background-activity') {
    return {
      type: 'cloud.background.activity.changed',
      data: { v: 1, cloudAgentSessionId: update.cloudAgentSessionId, organizationId },
    };
  }
  if (update.kind === 'roster') {
    // The workspace sidebar refreshes the hosted summary and tab read for this exact workspace.
    // The remote CLI roster still invalidates by tenant; both reads are the authority.
    return { type: 'cloud.roster.changed', data: { v: 1, organizationId, worktreeId } };
  }
  if (organizationId === null) {
    return {
      type: 'cloud.sandbox.status',
      data: {
        v: 1,
        cloudAgentSessionId: update.cloudAgentSessionId,
        worktreeId: update.worktreeId,
        organizationId: null,
        sandbox: update.sandbox,
      },
    };
  }
  // An organization frame is a read trigger: the account-wide socket delivers it to every
  // non-subscription socket of the owner, but only the authorized organization read proves the
  // shared worktree. Routing fields let a matching page read.
  return {
    type: 'cloud.sandbox.status',
    data: {
      v: 1,
      cloudAgentSessionId: update.cloudAgentSessionId,
      worktreeId: update.worktreeId,
      organizationId,
    },
  };
}

/**
 * Fan one authorized publication out to the owning user's browser sockets. The caller has already
 * proved the owner reaches this exact session; this only builds the frame and delivers it.
 */
export function deliverCloudAgentLiveState(
  env: Env,
  ctx: LiveStateExecutionContext | undefined,
  publication: {
    kiloUserId: string;
    organizationId: string | null;
    /** The authorized workspace of the publication; null for a standalone chat. */
    worktreeId: string | null;
    update: CloudAgentLiveStateUpdate;
  }
): LiveStateDelivery {
  const { kiloUserId, organizationId, worktreeId, update } = publication;
  const bytes = new TextEncoder().encode(JSON.stringify(update)).byteLength;
  if (bytes > MAX_CLOUD_AGENT_LIVE_STATE_BYTES) {
    console.warn('Dropped oversized cloud agent live-state publication', {
      event: 'cloud_agent_live_state_push',
      kind: update.kind,
      outcome: 'too_large',
      bytes,
    });
    return 'too_large';
  }
  const event = publishedEvent(organizationId, worktreeId, update);
  const delivery = getUserConnectionDO(env, { kiloUserId })
    .notifySessionEvent(event)
    .then(result => {
      console.log('Cloud agent live-state publication delivered', {
        event: 'cloud_agent_live_state_push',
        kind: update.kind,
        outcome: 'delivered',
        delivered: result.delivered,
        bytes,
      });
    })
    .catch(error => {
      console.warn('Cloud agent live-state publication failed', {
        event: 'cloud_agent_live_state_push',
        kind: update.kind,
        outcome: 'failed',
        bytes,
        error: error instanceof Error ? error.message : String(error),
      });
    });
  ctx?.waitUntil(delivery);
  console.log('Cloud agent live-state publication queued', {
    event: 'cloud_agent_live_state_push',
    kind: update.kind,
    outcome: 'queued',
    bytes,
  });
  return 'published';
}

export type AuthorizedLiveStateOutcome = LiveStateDelivery | 'refused';

function refuse(update: CloudAgentLiveStateUpdate, reason: string): 'refused' {
  console.warn('Refused cloud agent live-state publication', {
    event: 'cloud_agent_live_state_push',
    kind: update.kind,
    outcome: 'refused',
    reason,
  });
  return 'refused';
}

/**
 * The HTTP transport's authorization: the frame's registration identity, not only its routing
 * fields. It proves that the exact owner still reaches the exact Kilo session and Cloud Agent
 * session in the exact tenant, that the session is not retiring, and that the frame's workspace is
 * the one that carries that exact chat. A workspace chat must be a manifest member of the named
 * workspace (or name the worktree its retired row records); a rowless standalone chat resolves
 * through Session Sync's summary index, where an organization session also needs live membership.
 * A chat of the same owner in a different workspace is refused.
 */
export async function publishAuthorizedCloudAgentLiveState(
  env: Env,
  ctx: LiveStateExecutionContext | undefined,
  request: PublishCloudAgentLiveStateRequest
): Promise<AuthorizedLiveStateOutcome> {
  const { identity, update } = request;
  if (update.cloudAgentSessionId !== identity.cloudAgentSessionId) {
    return refuse(update, 'session_mismatch');
  }
  if (update.kind === 'sandbox-status' && (update.worktreeId ?? null) !== identity.worktreeId) {
    return refuse(update, 'worktree_mismatch');
  }
  const db = getWorkerDb(env.HYPERDRIVE.connectionString);
  const accessible = await queryAccessibleCloudAgentSessionWorktree(db, {
    kiloUserId: identity.kiloUserId,
    cloudAgentSessionId: identity.cloudAgentSessionId,
    expectedOrganizationId: identity.organizationId,
  });
  if (accessible !== null) {
    if (accessible.kiloSessionId !== identity.kiloSessionId) {
      return refuse(update, 'kilo_session_mismatch');
    }
    if (accessible.organizationId !== identity.organizationId) {
      return refuse(update, 'tenant_mismatch');
    }
    // The row or manifest membership names the chat's workspace. A publication that names another
    // workspace of the same owner is not that chat's state.
    if (accessible.worktreeId !== identity.worktreeId) {
      return refuse(update, 'session_worktree_mismatch');
    }
    if (
      await queryRetiringHostedSession(db, {
        kiloUserId: identity.kiloUserId,
        kiloSessionId: identity.kiloSessionId,
        organizationId: identity.organizationId,
      })
    ) {
      return refuse(update, 'retiring');
    }
  } else {
    // Only a rowless standalone chat may resolve from Session Sync; a publication that names a
    // workspace has no workspace binding for that chat here.
    if (identity.worktreeId !== null) {
      return refuse(update, 'session_worktree_mismatch');
    }
    const hosted = await resolveAccessibleKiloSession(env, {
      kiloUserId: identity.kiloUserId,
      kiloSessionId: identity.kiloSessionId,
      expectedOrganizationId: identity.organizationId,
      expectedCloudAgentSessionScopeId: identity.cloudAgentSessionId,
    });
    if (hosted === null) return refuse(update, 'not_accessible');
  }
  if (identity.worktreeId !== null) {
    const workspace = await resolveWorktreeAccess(db, {
      kiloUserId: identity.kiloUserId,
      worktreeId: identity.worktreeId,
      organizationId: identity.organizationId,
    });
    if (workspace === null) return refuse(update, 'workspace_not_accessible');
  }
  return deliverCloudAgentLiveState(env, ctx, {
    kiloUserId: identity.kiloUserId,
    organizationId: identity.organizationId,
    worktreeId: identity.worktreeId,
    update,
  });
}
