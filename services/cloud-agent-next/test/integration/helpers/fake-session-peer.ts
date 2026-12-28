import type { SandboxControlV2 } from '../../../src/control-plane/sandbox/sandbox-do.js';
import type {
  ControlPlaneSessionPeer,
  ControlRuntimeCredentialProxyFence,
} from '../../../src/control-plane/sandbox/session-peers.js';
import {
  createRuntimeProxyGrant,
  issueRuntimeCredentialProxyHandle,
} from '../../../src/runtime-credential-proxy.js';
import type {
  ControlPlaneEventsNotification,
  ControlPlaneOutcome,
  ControlPlaneRouteUpdate,
  ControlPlaneWorkspaceStoppedPayload,
} from '../../../src/shared/control-plane-protocol.js';
import type { CloudWakeup } from '../../../src/shared/cloud-wakeup.js';
import type { Env } from '../../../src/types.js';
import type { WorktreeChangesReady } from '../../../src/control-plane/worktree-changes-ready.js';
import { CurrentSessionMetadataSchema } from '../../../src/persistence/session-metadata.js';
import { sessionDoName } from '../../../src/session-identity.js';

export type RecordedRouteUpdate = { sessionId: string; update: ControlPlaneRouteUpdate };
export type RecordedEvents = { sessionId: string; notification: ControlPlaneEventsNotification };
export type RecordedWorkspaceStop = {
  sessionId: string;
  payload: ControlPlaneWorkspaceStoppedPayload;
};

/**
 * A synthetic Session DO peer. The real V2 Session DO is B4, so the Sandbox DO
 * takes an injectable factory; this records what it received per session.
 */
export class FakeSessionPeer {
  readonly routeUpdates: RecordedRouteUpdate[] = [];
  readonly workspacePreparationSettled: string[] = [];
  readonly events: RecordedEvents[] = [];
  readonly outcomes: ControlPlaneOutcome[] = [];
  readonly workspaceStops: RecordedWorkspaceStop[] = [];
  /** When false, `onWorkspaceStopped` fails so the Sandbox must replay it. */
  workspaceStopOnline = true;
  readonly worktreeChanges: Array<{ sessionId: string; notification: WorktreeChangesReady }> = [];
  /** Every notification in arrival order, across kinds. */
  readonly received: Array<{
    kind:
      | 'route'
      | 'events'
      | 'outcome'
      | 'workspace_stopped'
      | 'worktree_changes'
      | 'workspace-preparation-settled';
    sessionId: string;
  }> = [];
  /** Delegation expiry this peer reports, so handoff selection is controllable. */
  delegationExpiresAt: number | null = null;
  /** Canonical latest wakeup the peer reports to route preparation. */
  wakeup: CloudWakeup | null = null;
  runtimeProxyForSession?: ReturnType<typeof createRuntimeProxyMintingPeer>;

  forSession(sessionId: string): ControlPlaneSessionPeer {
    return {
      getWakeup: async () => this.wakeup,
      onRoute: async update => {
        if (update.state === 'workspace-preparation-settled') {
          this.received.push({ kind: update.state, sessionId });
          this.workspacePreparationSettled.push(sessionId);
          return;
        }
        this.received.push({ kind: 'route', sessionId });
        this.routeUpdates.push({ sessionId, update });
      },
      onEvents: async notification => {
        this.received.push({ kind: 'events', sessionId });
        this.events.push({ sessionId, notification });
      },
      onOutcome: async outcome => {
        this.received.push({ kind: 'outcome', sessionId });
        this.outcomes.push(outcome);
      },
      onWorkspaceStopped: async payload => {
        if (!this.workspaceStopOnline) throw new Error('workspace stop dropped');
        this.received.push({ kind: 'workspace_stopped', sessionId });
        this.workspaceStops.push({ sessionId, payload });
      },
      getRuntimeProxyDelegationExpiresAt: async () => this.delegationExpiresAt,
      onWorktreeChangesReady: async notification => {
        this.received.push({ kind: 'worktree_changes', sessionId });
        this.worktreeChanges.push({ sessionId, notification });
        return true;
      },
      issueRuntimeCredentialProxyGrant: async fence =>
        (await this.runtimeProxyForSession?.(sessionId).issueRuntimeCredentialProxyGrant(fence)) ??
        null,
    };
  }

  routeUpdatesFor(sessionId: string): ControlPlaneRouteUpdate[] {
    return this.routeUpdates
      .filter(entry => entry.sessionId === sessionId)
      .map(entry => entry.update);
  }
}

/**
 * A Session peer that mints a real, verifiable runtime-proxy handle for the fence
 * the Sandbox DO passes, without a real Session DO. Sandbox-level tests need
 * `bindRuntimeCredentialProxyHandle` to accept the handle; they do not resolve it.
 */
export function createRuntimeProxyMintingPeer(
  env: Pick<Env, 'NEXTAUTH_SECRET'>,
  identity: (sessionId: string) => { userId: string; kiloSessionId: string },
  leaseMs = 24 * 60 * 60_000
): (sessionId: string) => ControlPlaneSessionPeer {
  return sessionId => ({
    onRoute: async () => undefined,
    recordWorkspaceReset: async () => false,
    onWorkspaceStopped: async () => undefined,
    onEvents: async () => undefined,
    onOutcome: async () => undefined,
    // A deliberately long, live delegation so handoff selection can pick this
    // synthetic member without a real authorization store.
    getRuntimeProxyDelegationExpiresAt: async () => Date.now() + 24 * 60 * 60_000,
    onWorktreeChangesReady: async () => true,
    issueRuntimeCredentialProxyGrant: async (fence: ControlRuntimeCredentialProxyFence) => {
      const { userId, kiloSessionId } = identity(sessionId);
      const now = Date.now();
      const grant = createRuntimeProxyGrant({
        plane: 'control',
        allocationId: fence.allocationId,
        providerInstanceId: fence.providerInstanceId,
        connectionId: fence.connectionId,
        wrapperInstanceId: fence.wrapperInstanceId,
        authorizationId: crypto.randomUUID(),
        sessionId,
        kiloSessionId,
        userId,
        mode: 'contained',
        // The real Session DO derives the handle lease from the member's
        // delegation, which is far beyond the 1-hour proactive threshold. A lease
        // equal to the threshold would make a sibling's no-mint decision depend
        // on whether its prepare crosses a wall-clock second boundary (the JWT
        // `exp` is second-granular), which is nondeterministic.
        leaseExpiresAt: now + leaseMs,
        state: 'active',
        issuedAt: now,
      });
      return issueRuntimeCredentialProxyHandle(env, grant, now);
    },
  });
}

/** Lifecycle tests fake credential issuance while preserving the real Session DO notifications. */
export function installFakeRuntimeProxyPeer(
  instance: SandboxControlV2,
  identityFor?: (
    ownerId: string,
    sessionId: string
  ) => Promise<{ userId: string; kiloSessionId: string } | null>
): void {
  const peerFor = instance.sessionPeerFor.bind(instance);
  instance.sessionPeerFor = (ownerId, sessionId) => {
    const peer = peerFor(ownerId, sessionId);
    if (peer === null) return null;
    return {
      ...(peer.getWakeup ? { getWakeup: () => peer.getWakeup?.() ?? Promise.resolve(null) } : {}),
      changeWakeup: (command, scope) =>
        peer.changeWakeup?.(command, scope) ??
        Promise.resolve({ ok: false, error: 'No wakeup peer' }),
      onRoute: update => peer.onRoute(update),
      recordWorkspaceReset: input => peer.recordWorkspaceReset(input),
      onWorkspaceStopped: payload => peer.onWorkspaceStopped(payload),
      onEvents: notification => peer.onEvents(notification),
      onOutcome: outcome => peer.onOutcome(outcome),
      onWorktreeChangesReady: notification => peer.onWorktreeChangesReady(notification),
      getRuntimeProxyDelegationExpiresAt: async () => Date.now() + 24 * 60 * 60_000,
      issueRuntimeCredentialProxyGrant: async fence => {
        let identity;
        if (identityFor) {
          identity = await identityFor(ownerId, sessionId);
        } else {
          const metadata = CurrentSessionMetadataSchema.safeParse(
            await instance.env.SANDBOX_SESSION.getByName(
              sessionDoName(ownerId, sessionId)
            ).getMetadata()
          );
          identity =
            metadata.success && metadata.data.auth.kiloSessionId
              ? { userId: ownerId, kiloSessionId: metadata.data.auth.kiloSessionId }
              : null;
        }
        if (!identity) throw new Error('Missing registered Kilo session');
        const mint = createRuntimeProxyMintingPeer(instance.env, () => identity);
        return mint(sessionId).issueRuntimeCredentialProxyGrant(fence);
      },
    };
  };
}
