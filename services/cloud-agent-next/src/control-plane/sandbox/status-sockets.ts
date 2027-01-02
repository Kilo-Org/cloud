import {
  checkUtsSocketRevocation,
  nextUtsSocketAlarm,
  recheckUtsSockets,
  revalidateUtsSocket,
  UTS_SOCKET_RETRY_CLOSE_CODE,
  utsSocketAuthorizationExpired,
  utsSocketHeaderState,
  utsSocketLiveness,
  utsSocketLivenessSchema,
  utsSocketRecheckDue,
} from '../../uts-socket-revocation.js';
import { logger } from '../../logger.js';
import type { SandboxStatusSnapshot } from '../../shared/sandbox-status.js';
import { closeWebSocketQuietly } from '../../shared/websocket-close.js';
import type { Env } from '../../types.js';
import type { AllocationState, AllocationView } from './allocation.js';
import type { Platform } from './platform.js';
import type { RouteDatabase } from './routes.js';
import { readRuntimeIdentity } from './runtime-identity.js';
import { projectAllocationStatusSnapshot } from './status-snapshot.js';
import { readWorkspaceSpecPolicy, type WorkspaceSpecPolicy } from './workspace-spec.js';
import {
  workspaceSnapshotIdentitySchema,
  workspaceSnapshotStatus,
  type WorkspaceSnapshotIdentity,
  type WorkspaceSnapshotStatus,
} from './workspace-snapshot.js';

/** The runtime tag of a status socket, which is also its attachment's `kind`. */
const STATUS_SOCKET = 'sandbox-status';

const statusUtsRechecks = new WeakMap<WebSocket, Promise<unknown>>();

/**
 * The end of a viewer socket that has no UTS session to recheck, or null.
 * Non-finite values are returned as NaN so callers fail closed on them.
 */
function viewerExpiresAt(attachment: unknown): number | null {
  if (typeof attachment !== 'object' || attachment === null || !('viewerExpiresAt' in attachment)) {
    return null;
  }
  const value = (attachment as { viewerExpiresAt?: unknown }).viewerExpiresAt;
  if (typeof value !== 'number') return null;
  return Number.isFinite(value) ? value : Number.NaN;
}

/** Closes a viewer socket past its end, so the viewer reconnects and is authorized again. */
function closeExpiredViewer(socket: WebSocket, attachment: unknown): boolean {
  const expiresAt = viewerExpiresAt(attachment);
  if (expiresAt === null) return false;
  if (expiresAt > Date.now()) return false;
  closeWebSocketQuietly(socket, UTS_SOCKET_RETRY_CLOSE_CODE, 'Session revalidation required');
  return true;
}

/** What a status snapshot reads besides storage. Each is read when a snapshot is built. */
type StatusReads = {
  /** Read when a UTS check runs: tests change the env on a live instance. */
  env(): Env;
  allocation(): Promise<AllocationState>;
  /** The allocation with the provider that serves it. */
  view(state: AllocationState): AllocationView;
  idleTimeoutMs(state: AllocationState | null): number;
};

type StatusSnapshot = SandboxStatusSnapshot & WorkspaceSnapshotStatus;

/**
 * The status sockets the Session DO opens for its viewers: their attachment, the UTS recheck that
 * holds a frame until the viewer's session is proven live, and the snapshot each one receives.
 */
export function createStatusSockets(
  ctx: Pick<DurableObjectState, 'getWebSockets' | 'acceptWebSocket' | 'waitUntil' | 'storage'>,
  db: RouteDatabase,
  reads: StatusReads
) {
  const project = (state: AllocationState | null): SandboxStatusSnapshot => {
    const allocation = state === null ? null : reads.view(state);
    return projectAllocationStatusSnapshot({
      allocation,
      observedAt: Date.now(),
      inactivityTimeoutMs: reads.idleTimeoutMs(allocation),
      runtimeIdentity: readRuntimeIdentity(ctx.storage.kv, allocation?.allocationId ?? null),
    });
  };

  const snapshot = (
    state: AllocationState | null,
    identity: WorkspaceSnapshotIdentity | null
  ): StatusSnapshot => ({ ...project(state), ...workspaceSnapshotStatus(db, identity) });

  const deliver = (socket: WebSocket, sessionId: string, payload: StatusSnapshot): void => {
    try {
      socket.send(
        JSON.stringify({
          eventId: 0,
          executionId: '',
          sessionId,
          streamEventType: 'cloud.sandbox.status',
          timestamp: new Date(payload.observedAt).toISOString(),
          data: payload,
        })
      );
    } catch {
      closeWebSocketQuietly(socket, 1011, 'Status delivery failed');
    }
  };

  /**
   * Whether a status socket may receive this snapshot. A due UTS recheck holds the frame and
   * resolves in the background (snapshots are periodic); a revoked or expired authorization
   * closes the socket.
   */
  const mayReceive = (socket: WebSocket, attachment: Record<string, unknown>): boolean => {
    if (closeExpiredViewer(socket, attachment)) return false;
    if (!('utsSid' in attachment)) return true;
    const parsedState = utsSocketLivenessSchema.safeParse(attachment);
    if (!parsedState.success) {
      closeWebSocketQuietly(socket, 1008, 'Invalid session');
      return false;
    }
    const state = parsedState.data;
    if (state.utsSid === undefined) return true;
    const now = Date.now();
    if (utsSocketAuthorizationExpired(state, now)) {
      closeWebSocketQuietly(socket, 1008, 'Session expired');
      return false;
    }
    if (!utsSocketRecheckDue(state, now)) return true;
    if (statusUtsRechecks.has(socket)) return false;
    const pending = revalidateUtsSocket(socket, state, record =>
      checkUtsSocketRevocation(reads.env(), promise => ctx.waitUntil(promise), record)
    ).then(async allowed => {
      if (!allowed) return;
      const sessionId = typeof attachment.sessionId === 'string' ? attachment.sessionId : undefined;
      if (sessionId !== undefined) {
        const parsed = workspaceSnapshotIdentitySchema.safeParse(
          'identity' in attachment ? attachment.identity : null
        );
        const allocation = await reads.allocation();
        if (utsSocketAuthorizationExpired(state, Date.now())) {
          closeWebSocketQuietly(socket, 1008, 'Session expired');
          return;
        }
        if (socket.readyState === WebSocket.OPEN) {
          deliver(socket, sessionId, snapshot(allocation, parsed.success ? parsed.data : null));
        }
      }
    });
    statusUtsRechecks.set(socket, pending);
    ctx.waitUntil(
      pending
        .finally(() => statusUtsRechecks.delete(socket))
        .catch(error => {
          logger
            .withFields({ error: error instanceof Error ? error.name : typeof error })
            .error('Sandbox status recheck failed');
        })
    );
    return false;
  };

  return {
    /** Whether `socket` is a status socket, which carries no wrapper frames. */
    is(socket: WebSocket): boolean {
      const attachment: unknown = socket.deserializeAttachment();
      return (
        typeof attachment === 'object' &&
        attachment !== null &&
        'kind' in attachment &&
        attachment.kind === STATUS_SOCKET
      );
    },
    /** When the next status socket owes a UTS recheck or expires, or null. */
    alarmAt(): number | null {
      const sockets = ctx.getWebSockets(STATUS_SOCKET);
      const times: number[] = [];
      const utsAlarm = nextUtsSocketAlarm(sockets);
      if (utsAlarm !== null) times.push(utsAlarm);
      for (const socket of sockets) {
        if (socket.readyState !== WebSocket.OPEN) continue;
        const expiresAt = viewerExpiresAt(socket.deserializeAttachment());
        if (expiresAt === null) continue;
        times.push(Number.isFinite(expiresAt) ? expiresAt : Date.now());
      }
      return times.length === 0 ? null : Math.min(...times);
    },
    /** Rechecks every status socket whose UTS recheck is due and closes the expired ones. */
    async recheck(): Promise<void> {
      const sockets = ctx.getWebSockets(STATUS_SOCKET);
      for (const socket of sockets) closeExpiredViewer(socket, socket.deserializeAttachment());
      await recheckUtsSockets(sockets, record =>
        checkUtsSocketRevocation(reads.env(), promise => ctx.waitUntil(promise), record)
      );
    },
    snapshot,
    /** Sends `state`'s snapshot to every status socket that may receive it. */
    broadcast(state: AllocationState): void {
      const sockets = ctx.getWebSockets(STATUS_SOCKET);
      if (sockets.length === 0) return;
      // The allocation projection is identical for every socket; only the
      // per-workspace snapshot fields differ.
      const allocationSnapshot = project(state);
      const workspaceStatuses = new Map<string, WorkspaceSnapshotStatus>();
      // The workspace policy is sandbox-wide, so read the policy at most once per broadcast,
      // and only when a socket actually carries a non-null identity.
      let workspaceSpec: WorkspaceSpecPolicy | null | undefined;
      for (const socket of sockets) {
        const attachment: unknown = socket.deserializeAttachment();
        if (
          typeof attachment === 'object' &&
          attachment !== null &&
          'sessionId' in attachment &&
          typeof attachment.sessionId === 'string'
        ) {
          if (!mayReceive(socket, attachment)) {
            continue;
          }
          const parsed = workspaceSnapshotIdentitySchema.safeParse(
            'identity' in attachment ? attachment.identity : null
          );
          const identity = parsed.success ? parsed.data : null;
          const key =
            identity === null
              ? ''
              : [
                  identity.sandboxId,
                  identity.userId,
                  identity.workspaceId,
                  identity.directory,
                  identity.orgId ?? '',
                ].join('\0');
          let workspaceStatus = workspaceStatuses.get(key);
          if (workspaceStatus === undefined) {
            if (identity !== null && workspaceSpec === undefined) {
              workspaceSpec = readWorkspaceSpecPolicy(db);
            }
            workspaceStatus = workspaceSnapshotStatus(db, identity, workspaceSpec);
            workspaceStatuses.set(key, workspaceStatus);
          }
          deliver(socket, attachment.sessionId, { ...allocationSnapshot, ...workspaceStatus });
        }
      }
    },
    /**
     * Accepts a status socket for a viewer the caller authorized and sends it `allocation`'s
     * snapshot. A socket with a UTS session or an end runs `arm` once accepted, so the alarm
     * covers it; a failed `arm` closes the socket and throws.
     */
    async open(
      input: {
        sessionId: string;
        identity: WorkspaceSnapshotIdentity | null;
        headers: Headers;
        allocation: AllocationState;
        /** Set by the Session DO for a viewer without a UTS session. */
        viewerExpiresAt?: number;
      },
      arm: () => Promise<void>
    ): Promise<Response> {
      const { sessionId, identity, allocation } = input;
      const utsHeaders = utsSocketHeaderState(input.headers);
      if (utsHeaders.kind === 'invalid') return new Response('Unauthorized', { status: 401 });
      const utsSocket = utsHeaders.kind === 'valid' ? utsHeaders.record : null;
      const attachment = {
        kind: STATUS_SOCKET,
        sessionId,
        identity,
        ...(input.viewerExpiresAt === undefined ? {} : { viewerExpiresAt: input.viewerExpiresAt }),
        ...utsSocketLiveness(utsSocket),
      };
      if (utsSocketAuthorizationExpired(attachment, Date.now())) {
        return new Response('Session expired', { status: 401 });
      }
      const pair = new WebSocketPair();
      ctx.acceptWebSocket(pair[1], [STATUS_SOCKET]);
      pair[1].serializeAttachment(attachment);
      if (utsSocket !== null || input.viewerExpiresAt !== undefined) {
        try {
          await arm();
        } catch (error) {
          closeWebSocketQuietly(pair[1], 1011, 'Sandbox status connection failed');
          throw error;
        }
      }
      if (pair[1].readyState === WebSocket.OPEN && mayReceive(pair[1], attachment)) {
        deliver(pair[1], sessionId, snapshot(allocation, identity));
      }
      return new Response(null, { status: 101, webSocket: pair[0] });
    },
  };
}

export type StatusSockets = ReturnType<typeof createStatusSockets>;

/** The owners the status flows ask. Each answer is read when it is used. */
type StatusOwners = {
  status: StatusSockets;
  allocation: { read(): Promise<AllocationState> };
  sessions: { owner(): Promise<string | null> };
};

/**
 * Opens a status socket for the Session DO, which forwards this internal path only for an
 * authorized viewer; the stored owner must match the one it names. A sandbox with no owner
 * has no allocation, so a session registered before its first preparation is refused for a
 * reason of its own. Enqueues itself.
 */
export function openStatusSocket(
  platform: Platform,
  owners: StatusOwners,
  request: Request,
  url: URL
): Promise<Response> {
  return platform.enqueue(async () => {
    const owner = await owners.sessions.owner();
    if (owner === null) return new Response('Sandbox not allocated', { status: 409 });
    const sessionId = url.searchParams.get('sessionId');
    if (owner !== url.searchParams.get('ownerId') || !sessionId)
      return new Response('Sandbox owner mismatch', { status: 403 });
    const allocation = await owners.allocation.read();
    const parsedIdentity = workspaceSnapshotIdentitySchema.safeParse({
      sandboxId: platform.sandboxId,
      userId: owner,
      workspaceId: url.searchParams.get('workspaceId'),
      directory: url.searchParams.get('directory'),
      orgId: url.searchParams.get('orgId') ?? undefined,
    });
    const viewerEnd = Number(url.searchParams.get('viewerExpiresAt') ?? undefined);
    return owners.status.open(
      {
        sessionId,
        identity: parsedIdentity.success ? parsedIdentity.data : null,
        headers: request.headers,
        allocation,
        ...(Number.isSafeInteger(viewerEnd) ? { viewerExpiresAt: viewerEnd } : {}),
      },
      () => platform.reschedule()
    );
  });
}

/**
 * The status snapshot without a socket. It never probes the provider or the wrapper; no owner
 * means no evidence, so the snapshot is `unknown`. The workspace fields come only for an identity
 * of this sandbox and its owner. Enqueues itself.
 */
export function readStatusSnapshot(
  platform: Platform,
  owners: StatusOwners,
  identity: WorkspaceSnapshotIdentity | null
): Promise<StatusSnapshot> {
  return platform.enqueue(async () => {
    const owner = await owners.sessions.owner();
    const allocation = owner === null ? null : await owners.allocation.read();
    const parsedIdentity = workspaceSnapshotIdentitySchema.safeParse(identity);
    return owners.status.snapshot(
      allocation,
      parsedIdentity.success &&
        parsedIdentity.data.sandboxId === platform.sandboxId &&
        parsedIdentity.data.userId === owner
        ? parsedIdentity.data
        : null
    );
  });
}
