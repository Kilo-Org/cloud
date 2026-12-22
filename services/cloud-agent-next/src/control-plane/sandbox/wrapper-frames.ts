import { acceptRuntimeContract } from './runtime-contract.js';
import {
  readWorkspaceSnapshot,
  readWorkspaceSnapshotAllocation,
  writeWorkspaceSnapshotAllocation,
  markWorkspaceSnapshotPrepared,
} from './workspace-snapshot.js';
import { storeCommandFailureNote } from './command-failure-note.js';
import { withTimeout } from '@kilocode/worker-utils';
import type { drizzle } from 'drizzle-orm/durable-sqlite';
import { readCloudAgentNextSecret } from '../../secrets.js';
import { type CloudWakeup, type CloudWakeupReply } from '../../shared/cloud-wakeup.js';
import { isRecord } from '../../shared/kilo-event.js';
import { type ProviderAdapter } from '../../sandbox-control/provider.js';
import { logger } from '../../logger.js';
import { localCredentialIssuer } from '../../uts-local-credentials.js';
import { logControlDiagnostic } from '../../sandbox-control/diagnostics.js';
import { commandFailureDiagnostic } from '../../sandbox-control/command-failure-diagnostic.js';
import {
  CONTROL_PLANE_PROTOCOL_VERSION,
  controlPlaneWrapperFrameSchema,
  type ControlPlaneCommandFailure,
  type ControlPlaneRouteSpec,
  type ControlPlaneWrapperFrame,
} from '../../shared/control-plane-protocol.js';
import { resolveControlPlaneTimers } from '../../shared/control-plane-timers.js';
import { type AgentSandboxProvider, type Env } from '../../types.js';
import { connectionMatches, type AllocationState } from './allocation.js';
import {
  touchActivity,
  touchWorkspaceActivity,
  type WorkspaceTouchOwners,
} from './allocation-events.js';
import {
  notifyPreparingRoutes,
  onRouteFailed,
  onRouteProgress,
  onRouteReady,
  readRoute,
  type RouteContext,
  type RouteRecord,
} from './routes.js';
import type { WorkspaceProcesses } from './workspace-processes.js';
import type { Platform } from './platform.js';
import {
  beginFactoryWorkspaceStop,
  beginWorkspaceLeaseStop,
  startWorkspaceStop,
  type StopOwners,
} from './workspace-stop.js';
import { workspaceReconnectAdmission } from './workspace-lease.js';
import { confirmRepositoryLaunch } from './repository-launch.js';
import { type SessionPeers } from './session-peers.js';
import {
  runtimeHarnessField,
  validateAllocationCredential,
  type WrapperOwners,
} from './wrapper-link.js';
import { writeRuntimeIdentity } from './runtime-identity.js';
import {
  markWorkspacePrepareFailed,
  readWorkspaceSpec,
  requiresSandboxV1,
  workspaceMutable,
} from './workspace-spec.js';
import {
  acknowledgeSandboxProcessSignal,
  hasLiveSandboxProcesses,
  markSandboxProcessRunning,
  readSandboxProcess,
  recordSandboxProcessExit,
  recordSandboxProcessOutput,
  reconcileSandboxProcesses,
} from './sandbox-processes.js';
import type { WorkspaceIo } from './workspace-io.js';
import { serveHistoryPage, serveRecentHistory } from './history-pages.js';
import { createWorkspaceHistoryReader, readWorkspaceHistorySessions } from './workspace-history.js';
import { getPgDb } from '../../db/pg.js';
import { serveTransferGrant } from './transfer-grants.js';
import { type ProviderHelloAdmission, type ProviderHelloDecision } from './provider-lifecycle.js';
import { type PendingRequests } from './control-requests.js';
import {
  failPendingWorkspaceRestore,
  failWorkspaceSnapshotStart,
  workspaceSnapshotFailureDetail,
  type SnapshotStartOwners,
} from './snapshot-start.js';

/**
 * Frames from the old (protocol version 1) wrapper use `request`/`event`
 * envelopes. V2 has no backward compatibility, so the socket is closed.
 */
function isLegacyWrapperFrame(value: unknown): boolean {
  if (!isRecord(value)) return false;
  return value.type === 'request' || value.type === 'response' || value.type === 'event';
}

const WRAPPER_BILLING_CHECK_MS = 30_000;

const wrapperMessageDecoder = new TextDecoder();

export type ParsedWrapperMessage = { ok: true; value: unknown } | { ok: false };

/** Decodes and parses one wrapper socket message at most once. */
export function parseWrapperMessage(message: string | ArrayBuffer): ParsedWrapperMessage {
  try {
    const text = typeof message === 'string' ? message : wrapperMessageDecoder.decode(message);
    return { ok: true, value: JSON.parse(text) };
  } catch {
    return { ok: false };
  }
}

/** Whether a parsed message is one of the bulk data frames that bypass the serial queue. */
export function isWrapperDataFrame(value: unknown): boolean {
  if (!isRecord(value)) return false;
  return value.type === 'sandbox.process.output' || value.type === 'sandbox.file.data';
}

type FrameDatabase = ReturnType<typeof drizzle>;

/**
 * The owners a wrapper frame fans out to, besides those an idle stop and hello admission ask.
 * Each answer is read when it is used.
 */
export type FrameOwners = StopOwners &
  WrapperOwners &
  SnapshotStartOwners &
  WorkspaceTouchOwners & {
    pending: PendingRequests;
    provider: { adapter(): ProviderAdapter; kind(): AgentSandboxProvider };
    snapshots: { fence(reason?: string): void };
    sessions: Pick<
      SessionPeers,
      'owner' | 'peer' | 'forwardEvents' | 'forwardOutcome' | 'wrapperDropped'
    >;
    routes: { context(state: AllocationState): RouteContext };
    credentials: {
      /** Resends a route's credentials when the ones the wrapper last got are not current. */
      ensureCurrent(sessionId: string, state: AllocationState): Promise<void>;
    };
    wakeup: {
      eligibility(route: RouteRecord, socket: WebSocket): ControlPlaneRouteSpec['cloudWakeup'];
      add(sessionId: string, orgId: string, wakeup: CloudWakeup): void;
    };
    processes: Pick<
      WorkspaceProcesses,
      'reconcileWorkspaceProcessSignals' | 'acceptExit' | 'acceptOutput'
    >;
    io: Pick<WorkspaceIo, 'acceptData'>;
  };

/**
 * Frames that carry bulk data bypass the serial lifecycle queue: a busy
 * stdout or file transfer must never delay a heartbeat, a grant renewal or a
 * prepare. They only append to bounded buffers and are safe out of order.
 */
export function handleSandboxDataFrame(
  db: FrameDatabase,
  owners: Pick<FrameOwners, 'io' | 'processes'>,
  ws: WebSocket,
  parsed: unknown
): boolean {
  if (!isRecord(parsed)) return false;
  const type = parsed.type;
  if (type !== 'sandbox.process.output' && type !== 'sandbox.file.data') return false;
  const frame = controlPlaneWrapperFrameSchema.safeParse(parsed);
  if (!frame.success) return false;
  const data = frame.data;
  if (data.type === 'sandbox.file.data') {
    owners.io.acceptData(data);
    return true;
  }
  if (data.type === 'sandbox.process.output') {
    recordSandboxProcessOutput(db, { pid: data.processId, seq: data.seq });
    owners.processes.acceptOutput(data, ws);
    return true;
  }
  return false;
}

/**
 * Handles one wrapper frame; call it on the serial queue. A hello that passes admission is held
 * and returned, for the caller to validate with the provider off the queue, finish with
 * `finishWrapperHello` and then release.
 */
export async function handleWrapperFrame(
  platform: Platform,
  storage: DurableObjectStorage,
  db: FrameDatabase,
  owners: FrameOwners,
  ws: WebSocket,
  parsed: ParsedWrapperMessage,
  validatedFrame?: ControlPlaneWrapperFrame
): Promise<ProviderHelloAdmission | void> {
  if (ws.readyState !== WebSocket.OPEN) return;
  const deadline = owners.wrapper.attachment(ws)?.helloDeadlineAt;
  if (deadline !== undefined && deadline <= Date.now()) {
    owners.wrapper.expireUnbound(Date.now());
    await platform.reschedule();
    return;
  }
  if (!parsed.ok) return;
  const parsedMessage = parsed.value;
  if (isLegacyWrapperFrame(parsedMessage)) {
    ws.close(1008, 'Unsupported protocol');
    return;
  }
  if (
    isRecord(parsedMessage) &&
    parsedMessage.type === 'hello' &&
    parsedMessage.protocolVersion !== CONTROL_PLANE_PROTOCOL_VERSION
  ) {
    owners.wrapper.send(ws, { type: 'shutdown', reason: 'unsupported_protocol_version' });
    ws.close(1008, 'Unsupported protocol');
    return;
  }
  let frame: ControlPlaneWrapperFrame;
  if (validatedFrame !== undefined) {
    frame = validatedFrame;
  } else {
    const result = controlPlaneWrapperFrameSchema.safeParse(parsedMessage);
    if (!result.success) return;
    frame = result.data;
  }
  const attachment = owners.wrapper.attachment(ws);

  if (frame.type === 'hello') {
    if (attachment?.connectionId !== undefined || owners.wrapper.helloPending(ws)) return;
    const credential = typeof attachment?.credential === 'string' ? attachment.credential : null;
    const accepted = await validateAllocationCredential(
      platform,
      owners,
      frame.allocationId,
      credential,
      attachment?.runtimeHarness
    );
    if (!accepted) {
      owners.wrapper.send(ws, { type: 'shutdown', reason: 'hello_rejected' });
      ws.close(1008, 'shutdown');
      return;
    }
    if (requiresSandboxV1(db) && frame.sandboxV1 !== true) {
      if (readWorkspaceSpec(db)?.desiredState === 'preparing')
        markWorkspacePrepareFailed(db, { error: 'sandbox_runtime_outdated' });
      logControlDiagnostic(
        'sandbox_v1_runtime_outdated',
        { sandboxId: platform.sandboxId, wrapperId: frame.wrapperId, reason: 'capability_missing' },
        'warn'
      );
      owners.wrapper.send(ws, { type: 'shutdown', reason: 'sandbox_runtime_outdated' });
      ws.close(1008, 'sandbox_runtime_outdated');
      return;
    }
    const admittedAllocation = await owners.allocation.read();
    owners.wrapper.holdHello(ws);
    return {
      frame,
      provider: owners.provider.adapter(),
      providerRef: admittedAllocation.providerRef,
      connectionId: admittedAllocation.connectionId,
      credential,
      deadlineAt: attachment?.helloDeadlineAt,
    };
  }

  // Frames from an unbound or superseded socket are ignored: a heartbeat
  // before `hello`, or a late frame from a replaced connection, cannot move
  // the allocation.
  if (
    attachment?.allocationId === undefined ||
    attachment.connectionId === undefined ||
    attachment.wrapperId === undefined
  ) {
    return;
  }

  const currentState = await owners.allocation.read();
  const current = connectionMatches(currentState, attachment.allocationId, attachment.connectionId);
  const now = Date.now();
  if (current && now - (attachment.billingCheckedAt ?? 0) >= WRAPPER_BILLING_CHECK_MS) {
    const blocked = await withTimeout(
      readWrapperBillingBlock(owners, currentState),
      billingReadTimeoutMs(platform.env()),
      'Sandbox billing state read timed out'
    ).catch(() => false);
    if (blocked) {
      await platform.dispatch({ type: 'stop-requested', at: now, reason: 'billing_blocked' });
      owners.pending.disconnect(ws);
      ws.close(4402, 'Container billing blocked');
      return;
    }
    owners.wrapper.write(ws, { ...attachment, billingCheckedAt: now });
  }

  if (frame.type === 'heartbeat') {
    await acceptHeartbeat(platform, db, owners, ws, frame, currentState, {
      allocationId: attachment.allocationId,
      connectionId: attachment.connectionId,
      heartbeatAck: attachment.heartbeatAck,
    });
    return;
  }

  // Every other frame means only that the socket is alive; the heartbeat
  // persists that liveness. Session frames also drive routes and are forwarded
  // to the session.
  // A superseded socket can stay open (the DO does not close it on
  // `stopping`), so only the current connection may move a route or forward.
  const ctx = owners.routes.context(currentState);
  switch (frame.type) {
    case 'sandbox.result': {
      // The process ID also correlates a start acknowledgement that arrives
      // after the waiting RPC is gone. Only the current allocation can confirm it.
      if (
        current &&
        frame.ok &&
        currentState.allocationId !== null &&
        typeof frame.result === 'object' &&
        frame.result !== null &&
        'processId' in frame.result &&
        frame.result.processId === frame.requestId &&
        readSandboxProcess(db, frame.requestId)?.allocationGeneration === currentState.allocationId
      ) {
        markSandboxProcessRunning(db, frame.requestId, currentState.allocationId);
      }
      if (
        current &&
        frame.ok &&
        currentState.allocationId !== null &&
        acknowledgeSandboxProcessSignal(db, frame.requestId, currentState.allocationId)
      ) {
        await platform.reschedule(currentState);
      }
      return;
    }
    case 'sandbox.process.exit': {
      // The wrapper replays retained terminal results as soon as it sees the
      // welcome, which can precede this DO's hello-accepted commit. An exit
      // only mutates the process table, so a frame from the same allocation is
      // accepted; a row from another allocation is ignored.
      if (!current && attachment.allocationId !== currentState.allocationId) return;
      const existing = readSandboxProcess(db, frame.processId);
      if (
        existing !== null &&
        existing.allocationGeneration !== null &&
        existing.allocationGeneration !== currentState.allocationId
      )
        return;
      recordSandboxProcessExit(db, {
        pid: frame.processId,
        exitCode: frame.exitCode ?? null,
        signal: frame.signal ?? null,
        timedOut: frame.timedOut === true,
        error: frame.error ?? null,
        endedAt: Date.now(),
      });
      owners.processes.acceptExit(frame);
      if (current && existing !== null) {
        if (!requiresSandboxV1(db)) await touchActivity(platform, owners, Date.now());
        else if (existing.status !== 'exited' && workspaceMutable(db))
          await touchWorkspaceActivity(platform, db, owners, currentState.allocationId);
      }
      logControlDiagnostic('sandbox_v1_process_exited', {
        sandboxId: platform.sandboxId,
        processId: frame.processId,
        exitCode: frame.exitCode ?? null,
        timedOut: frame.timedOut === true,
      });
      return;
    }
    case 'session.restore_attempt': {
      if (!current) return;
      const route = await readRoute(db, frame.sessionId);
      if (route?.state !== 'preparing') return;
      const { type: _type, ...timings } = frame;
      logControlDiagnostic('snapshot_restore_attempt_finished', {
        ...timings,
        sandboxId: platform.sandboxId,
        allocationId: currentState.allocationId,
        attemptId: route.attemptId,
        provider: owners.provider.kind(),
        stage: 'wrapper_restore',
        snapshotKind: 'session',
      });
      return;
    }
    case 'session.progress':
      await onRouteProgress(
        ctx,
        frame.sessionId,
        {
          step: frame.step,
          ...(frame.detail === undefined ? {} : { detail: frame.detail }),
        },
        current
      );
      return;
    case 'session.ready':
      if (frame.workspace !== undefined || frame.reviewCheckout !== undefined) {
        logger
          .withFields({
            sessionId: frame.sessionId,
            ...(frame.workspace === undefined ? {} : { workspace: frame.workspace }),
            ...(frame.reviewCheckout ?? {}),
          })
          .info('Control-plane workspace ready');
      }
      // Reconcile credentials for an adopted route that missed a fanout before
      // it is published ready. This handler already runs on the serial queue,
      // so a rotation cannot land between the resend and the transition.
      if (current) {
        await owners.credentials.ensureCurrent(frame.sessionId, currentState);
        await captureCommandFailureNote(
          platform,
          storage,
          db,
          frame.sessionId,
          frame.commandFailures
        );
        markWorkspaceSnapshotPrepared(
          db,
          currentState.allocationId,
          await readRoute(db, frame.sessionId)
        );
      }
      await onRouteReady(ctx, frame.sessionId, current, frame.reviewCheckout);
      return;
    case 'workspace.capture':
      // Legacy template capture cannot create private session checkpoints.
      if (current) {
        owners.wrapper.send(ws, {
          type: 'workspace.captured',
          sessionId: frame.sessionId,
          ok: false,
        });
      }
      return;
    case 'session.failed':
      await failSession(db, frame, currentState, current, ctx);
      return;
    case 'session.events':
      owners.sessions.forwardEvents(frame, current);
      return;
    case 'session.outcome':
      owners.sessions.forwardOutcome(frame, current);
      return;
    case 'events_dropped':
      if (current) owners.sessions.wrapperDropped(frame.dropped);
      return;
    case 'wakeup.request': {
      await requestWakeup(platform, db, owners, ws, frame, current);
      return;
    }
    case 'history.recent':
      if (current)
        platform.waitUntil(
          serveRecentHistory({
            frame,
            readRoute: async sessionId =>
              readWorkspaceSpec(db)?.spec.repositoryPolicy === 'isolated-read-only'
                ? null
                : readRoute(db, sessionId),
            readRecent: route => workspaceHistoryReader(platform, ws).readRecent(route),
            send: result => owners.wrapper.send(ws, result),
          })
        );
      return;
    case 'transfer.grant':
      if (current && attachment.transferGrants === true)
        void readCloudAgentNextSecret(platform.env(), 'NEXTAUTH_SECRET', {
          waitUntil: work => platform.waitUntil(work),
        }).then(
          signingSecret =>
            serveTransferGrant({
              frame,
              sandboxId: platform.sandboxId,
              state: currentState,
              signingSecret,
              send: result => owners.wrapper.send(ws, result),
            }),
          () =>
            serveTransferGrant({
              frame,
              sandboxId: platform.sandboxId,
              state: currentState,
              signingSecret: null,
              send: result => owners.wrapper.send(ws, result),
            })
        );
      return;
    case 'history.page':
      // Off the serial queue: a Session DO read must not hold other frames.
      if (current)
        platform.waitUntil(
          serveHistoryPage({
            frame,
            readRoute: async sessionId =>
              readWorkspaceSpec(db)?.spec.repositoryPolicy === 'isolated-read-only'
                ? null
                : readRoute(db, sessionId),
            authorizeWorkspaceSession: (route, target) =>
              withTimeout(
                workspaceHistoryReader(platform, ws).authorize(route, target),
                10_000,
                'Workspace history authorization timed out'
              ),
            session: async sessionId => {
              const owner = await owners.sessions.owner();
              return owner === null ? null : owners.sessions.peer(owner, sessionId);
            },
            send: result => owners.wrapper.send(ws, result),
          })
        );
      return;
    default:
      return;
  }
}

/** Records a heartbeat from the bound socket and stops an idle workspace. */
async function acceptHeartbeat(
  platform: Platform,
  db: FrameDatabase,
  owners: FrameOwners,
  ws: WebSocket,
  frame: Extract<ControlPlaneWrapperFrame, { type: 'heartbeat' }>,
  currentState: AllocationState,
  attachment: { allocationId: string; connectionId: string; heartbeatAck: true | undefined }
): Promise<void> {
  const state = currentState;
  if (!connectionMatches(state, attachment.allocationId, attachment.connectionId)) return;
  const at = Date.now();
  owners.processes.reconcileWorkspaceProcessSignals(state);
  if (frame.processes !== undefined) {
    const reconciliation = reconcileSandboxProcesses(
      db,
      frame.processes,
      at,
      attachment.allocationId
    );
    if (reconciliation.adopted.length > 0 || reconciliation.lost.length > 0)
      logControlDiagnostic('sandbox_v1_inventory_reconciled', {
        sandboxId: platform.sandboxId,
        adopted: reconciliation.adopted.length,
        lost: reconciliation.lost.length,
        exited: reconciliation.exited.length,
        source: 'heartbeat',
      });
  }
  const processBusy = hasLiveSandboxProcesses(db);
  await platform.dispatch({
    type: 'heartbeat',
    at,
    allocationId: attachment.allocationId,
    connectionId: attachment.connectionId,
    active: frame.active || (requiresSandboxV1(db) && processBusy),
  });
  if (frame.active || frame.workspaceBusy === true || processBusy)
    owners.snapshots.fence(frame.active ? 'active' : 'workspace_busy');
  const freshOnly = readWorkspaceSpec(db)?.spec.repositoryPolicy === 'isolated-read-only';
  const disk = freshOnly ? undefined : readWorkspaceSnapshotAllocation(db);
  if (
    !frame.active &&
    frame.workspaceBusy !== true &&
    !processBusy &&
    disk !== undefined &&
    disk.allocationId === state.allocationId &&
    state.connectionId !== null &&
    disk.idleConnectionId !== state.connectionId
  ) {
    writeWorkspaceSnapshotAllocation(db, {
      ...disk,
      idleConnectionId: state.connectionId,
    });
  }
  await platform.reschedule();
  if (
    !frame.active &&
    frame.workspaceBusy !== true &&
    !processBusy &&
    state.lastActivityAt !== null &&
    at >= state.lastActivityAt + owners.workspace.idleTimeoutMs(state)
  ) {
    if (requiresSandboxV1(db))
      platform.waitUntil(startWorkspaceStop(platform, db, owners, { kind: 'idle' }));
    else
      await platform.dispatch({
        type: 'stop-requested',
        at,
        reason: 'sandbox_stopped',
        trigger: 'idle-heartbeat',
      });
  }
  if (
    attachment.heartbeatAck &&
    connectionMatches(
      await owners.allocation.read(),
      attachment.allocationId,
      attachment.connectionId
    ) &&
    ws.readyState === WebSocket.OPEN &&
    owners.wrapper.attachment(ws)?.connectionId === attachment.connectionId
  ) {
    owners.wrapper.send(ws, { type: 'heartbeat_ack' });
  }
}

/** Fails a preparing route; a restore tail failure keeps the snapshot for "Start fresh". */
async function failSession(
  db: FrameDatabase,
  frame: Extract<ControlPlaneWrapperFrame, { type: 'session.failed' }>,
  currentState: AllocationState,
  current: boolean,
  ctx: RouteContext
): Promise<void> {
  logger
    .withFields({
      sessionId: frame.sessionId,
      step: frame.step ?? 'unknown',
      reason: frame.reason,
      ...(frame.subtype === undefined ? {} : { subtype: frame.subtype }),
      ...(frame.reviewCheckout ?? {}),
    })
    .warn('Control-plane prepare failed');
  if (frame.reason === 'workspace_setup_failed' && frame.step === 'restore') {
    if (!current) return;
    const route = await readRoute(db, frame.sessionId);
    const disk = readWorkspaceSnapshotAllocation(db);
    if (
      route?.state === 'preparing' &&
      currentState.allocationId !== null &&
      disk?.allocationId === currentState.allocationId &&
      disk.restore !== undefined
    ) {
      // A wrapper-side tail failure is permanent: the descriptor is kept
      // for an explicit "Start fresh" and this attempt never relaunches
      // from an image.
      writeWorkspaceSnapshotAllocation(db, {
        ...disk,
        recovery: {
          allocationId: currentState.allocationId,
          reason: 'workspace_wrapper_failed',
          failedAt: Date.now(),
        },
      });
      if (current) {
        // A retained disk has no capture time; an older descriptor is not its source.
        const capturedAt =
          disk.restore.retained === true
            ? undefined
            : readWorkspaceSnapshot(db, disk.owner.workspaceId)?.capturedAt;
        await notifyPreparingRoutes(ctx, {
          step: 'restore',
          detail: `Could not restore the workspace snapshot. ${
            capturedAt === undefined
              ? 'Start fresh to discard it and start again.'
              : `Start fresh discards changes since ${new Date(capturedAt).toISOString()}.`
          }`,
        });
      }
      // The wrapper's HEAD read can time out inside the restore step. Keep
      // its specific cause through this handler; the recovery record and
      // the "Start fresh" behavior stay unchanged.
      await onRouteFailed(
        ctx,
        frame.sessionId,
        'workspace_setup_failed',
        frame.subtype === 'commit_read_timeout'
          ? 'commit_read_timeout'
          : 'workspace_snapshot_start_failed',
        current,
        frame.reviewCheckout,
        undefined,
        {
          ...(frame.step === undefined ? {} : { step: frame.step }),
          ...(frame.gitFailure === undefined ? {} : { gitFailure: frame.gitFailure }),
        }
      );
      return;
    }
  }
  await onRouteFailed(
    ctx,
    frame.sessionId,
    frame.reason,
    frame.subtype,
    current,
    frame.reviewCheckout,
    frame.remoteBranchRefCount,
    {
      ...(frame.step === undefined ? {} : { step: frame.step }),
      ...(frame.gitFailure === undefined ? {} : { gitFailure: frame.gitFailure }),
    }
  );
}

/** Asks the chat's Session DO to change a Cloud wakeup, off the queue, and replies to the wrapper. */
async function requestWakeup(
  platform: Platform,
  db: FrameDatabase,
  owners: FrameOwners,
  ws: WebSocket,
  frame: Extract<ControlPlaneWrapperFrame, { type: 'wakeup.request' }>,
  current: boolean
): Promise<void> {
  if (!current) return;
  const route = await readRoute(db, frame.sessionId);
  const eligible = route && owners.wakeup.eligibility(route, ws);
  const owner = route?.credentialSource?.userId;
  const orgId = route?.credentialSource?.orgId;
  const reply = (result: CloudWakeupReply) =>
    owners.wrapper.send(ws, {
      type: 'wakeup.result',
      requestId: frame.requestId,
      result,
    });
  if (
    !route ||
    route.state !== 'ready' ||
    route.spec.kiloSessionId !== frame.kiloSessionId ||
    !eligible ||
    orgId == null ||
    owner === undefined
  ) {
    logControlDiagnostic('cloud_wakeup_rejected', {
      sessionId: frame.sessionId,
      reason: 'ineligible_route',
    });
    reply({ ok: false, error: 'Cloud wakeups are unavailable for this chat.' });
    return;
  }
  platform.waitUntil(
    (async () => {
      try {
        const scope = {
          sandboxId: platform.sandboxId,
          kiloSessionId: frame.kiloSessionId,
          directory: route.spec.directory,
          capability: eligible,
        };
        const sessionPeer = owners.sessions.peer(owner, frame.sessionId);
        if (!sessionPeer) throw new Error('Session unavailable');
        if (!sessionPeer.changeWakeup) {
          logControlDiagnostic('cloud_wakeup_rejected', {
            sessionId: frame.sessionId,
            reason: 'unsupported_session_peer',
          });
          reply({ ok: false, error: 'The session does not support Cloud wakeups.' });
          return;
        }
        const result = await sessionPeer.changeWakeup(frame.command, scope);
        if (result.ok && result.wakeup.state === 'pending') {
          await platform.enqueue(async () => {
            owners.wakeup.add(frame.sessionId, orgId, result.wakeup);
            await platform.reschedule();
          });
        }
        reply(result);
      } catch {
        logControlDiagnostic(
          'cloud_wakeup_request_failed',
          { sessionId: frame.sessionId, action: frame.command.action },
          'warn'
        );
        reply({ ok: false, error: 'Could not confirm the Cloud wakeup.' });
      }
    })()
  );
}

/**
 * Binds a hello the provider validated off the queue, unless its socket, the allocation or the
 * provider changed meanwhile; call it on the serial queue.
 */
export async function finishWrapperHello(
  platform: Platform,
  storage: DurableObjectStorage,
  db: FrameDatabase,
  owners: FrameOwners,
  ws: WebSocket,
  admission: ProviderHelloAdmission,
  decision: ProviderHelloDecision
): Promise<void> {
  const { frame, credential } = admission;
  let attachment = owners.wrapper.attachment(ws);
  if (ws.readyState !== WebSocket.OPEN || attachment?.connectionId !== undefined) return;
  if (admission.deadlineAt !== undefined && admission.deadlineAt <= Date.now()) {
    owners.wrapper.expireUnbound(Date.now());
    await platform.reschedule();
    return;
  }
  let admittedAllocation = await owners.allocation.read();
  if (
    owners.provider.adapter() !== admission.provider ||
    admittedAllocation.providerRef !== admission.providerRef ||
    admittedAllocation.connectionId !== admission.connectionId ||
    attachment?.credential !== credential ||
    attachment?.helloDeadlineAt !== admission.deadlineAt ||
    !(await validateAllocationCredential(
      platform,
      owners,
      frame.allocationId,
      credential,
      attachment?.runtimeHarness
    ))
  ) {
    ws.close(1008, 'Provider admission changed');
    return;
  }
  if (decision.kind === 'stop') {
    ws.close(1008, 'Provider launch validation failed');
    if (
      decision.reason === 'sandbox_lost' &&
      (await failPendingWorkspaceRestore(platform, db, owners, admittedAllocation, 'transient'))
    )
      return;
    await platform.dispatch({ type: 'provider-failed', at: Date.now(), reason: decision.reason });
    return;
  }
  if (decision.kind === 'retry') {
    ws.close(1013, 'Provider validation is temporarily unavailable');
    return;
  }
  if (
    requiresSandboxV1(db) &&
    owners.provider.durable() &&
    (admittedAllocation.kind === 'connected' || admittedAllocation.kind === 'disconnected') &&
    admittedAllocation.allocationId !== null
  ) {
    const computeAdmission = await workspaceReconnectAdmission(
      platform,
      db,
      owners,
      admittedAllocation.allocationId
    );
    if (!computeAdmission.ok) {
      if (computeAdmission.retryable === true) {
        ws.close(1013, 'Workspace compute admission is temporarily unavailable');
        return;
      }
      owners.wrapper.send(ws, { type: 'shutdown', reason: 'hello_rejected' });
      ws.close(1008, 'Workspace compute admission denied');
      const current = await owners.allocation.read();
      if (
        current.allocationId === admittedAllocation.allocationId &&
        (current.kind === 'connected' || current.kind === 'disconnected')
      ) {
        if (readWorkspaceSpec(db)?.spec.factoryGrantId !== undefined) {
          await beginFactoryWorkspaceStop(
            platform,
            db,
            owners,
            admittedAllocation.allocationId,
            computeAdmission.reason === 'workflow_not_authorized' ? true : undefined
          );
        } else {
          await beginWorkspaceLeaseStop(platform, db, owners, admittedAllocation.allocationId);
        }
        await platform.reschedule();
      }
      return;
    }
    if (
      ws.readyState !== WebSocket.OPEN ||
      owners.wrapper.attachment(ws)?.connectionId !== undefined
    )
      return;
    if (admission.deadlineAt !== undefined && admission.deadlineAt <= Date.now()) {
      owners.wrapper.expireUnbound(Date.now());
      await platform.reschedule();
      return;
    }
    const currentAllocation = await owners.allocation.read();
    const currentAttachment = owners.wrapper.attachment(ws);
    if (
      owners.provider.adapter() !== admission.provider ||
      currentAllocation.providerRef !== admission.providerRef ||
      currentAllocation.connectionId !== admission.connectionId ||
      (currentAllocation.kind !== 'connected' && currentAllocation.kind !== 'disconnected') ||
      currentAllocation.allocationId !== admittedAllocation.allocationId ||
      currentAttachment?.credential !== credential ||
      currentAttachment?.helloDeadlineAt !== admission.deadlineAt ||
      !(await validateAllocationCredential(
        platform,
        owners,
        frame.allocationId,
        credential,
        currentAttachment?.runtimeHarness
      ))
    ) {
      ws.close(1008, 'Provider admission changed');
      return;
    }
    attachment = currentAttachment;
    admittedAllocation = currentAllocation;
  }
  const freshOnly = readWorkspaceSpec(db)?.spec.repositoryPolicy === 'isolated-read-only';
  const disk = freshOnly ? undefined : readWorkspaceSnapshotAllocation(db);
  const workspaceSnapshots = !freshOnly && frame.workspaceSnapshots === true;
  if (
    disk?.allocationId === frame.allocationId &&
    disk.restore !== undefined &&
    (frame.workspaceSnapshots !== true ||
      (disk.restore.confirmation === 'hello' &&
        (disk.restore.retryAfterStop || frame.snapshotRestoreConfirmed !== true)))
  ) {
    logControlDiagnostic('workspace_snapshot_capability', {
      sandboxId: platform.sandboxId,
      workspaceId: disk.owner.workspaceId,
      allocationId: frame.allocationId,
      wrapperId: frame.wrapperId,
      advertised: frame.workspaceSnapshots === true,
      accepted: false,
      reason: 'restore_requires_capability',
    });
    owners.wrapper.send(ws, { type: 'shutdown', reason: 'hello_rejected' });
    ws.close(1008, 'Workspace snapshot capability required');
    if (disk.restore.retryAfterStop) {
      await failPendingWorkspaceRestore(platform, db, owners, admittedAllocation, 'transient');
      return;
    }
    platform.waitUntil(
      failWorkspaceSnapshotStart(
        platform,
        db,
        owners,
        frame.allocationId,
        'unsupported',
        workspaceSnapshotFailureDetail('unsupported')
      )
    );
    return;
  }
  if (!acceptRuntimeContract(storage.kv, frame.allocationId, attachment?.runtimeCapability)) {
    owners.wrapper.send(ws, { type: 'shutdown', reason: 'hello_rejected' });
    ws.close(1008, 'Runtime contract mismatch');
    return;
  }
  if (
    disk?.allocationId === frame.allocationId &&
    disk.restore?.confirmation === 'hello' &&
    !disk.restore.confirmed
  ) {
    writeWorkspaceSnapshotAllocation(db, {
      ...disk,
      restore: { ...disk.restore, confirmed: true },
      recovery: undefined,
    });
    logControlDiagnostic('workspace_snapshot_restore', {
      sandboxId: platform.sandboxId,
      workspaceId: disk.owner.workspaceId,
      allocationId: frame.allocationId,
      sourceAllocationId: disk.restore.sourceAllocationId,
      reason: 'confirmed',
    });
  }
  const connectionId = owners.wrapper.bind(
    ws,
    {
      credential,
      allocationId: frame.allocationId,
      wrapperId: frame.wrapperId,
      ...(attachment?.runtimeCapability ? { runtimeCapability: attachment.runtimeCapability } : {}),
      ...(frame.heartbeatAck ? { heartbeatAck: true } : {}),
      ...(workspaceSnapshots ? { workspaceSnapshots: true } : {}),
      ...(frame.redactsNamedSecrets ? { redactsNamedSecrets: true } : {}),
      ...(frame.installsSkillsSh ? { installsSkillsSh: true } : {}),
      ...(frame.startCommands ? { startCommands: true } : {}),
      ...(frame.worktreeGit ? { worktreeGit: true } : {}),
      ...(frame.transferGrants ? { transferGrants: true } : {}),
      ...(frame.previewTunnel ? { previewTunnel: true } : {}),
      ...(frame.supportsGitSigning ? { supportsGitSigning: true } : {}),
      ...(frame.autoGit ? { autoGit: true } : {}),
      ...(frame.sandboxTerminals ? { sandboxTerminals: true } : {}),
      ...(attachment?.workspaceConfiguration ? { workspaceConfiguration: true } : {}),
      ...(attachment?.freshAllocation ? { freshAllocation: true } : {}),
      ...(attachment?.runtimeInstructions ? { runtimeInstructions: true } : {}),
      ...(attachment?.runtimeWebSearch ? { runtimeWebSearch: true } : {}),
      ...(attachment?.reviewPublication ? { reviewPublication: true } : {}),
      ...(attachment?.reviewExpectedHead ? { reviewExpectedHead: true } : {}),
      ...(attachment?.reviewBaseBranch ? { reviewBaseBranch: true } : {}),
      ...(attachment?.cloudWakeups ? { cloudWakeups: true } : {}),
      ...(attachment?.cloudWakeupState ? { cloudWakeupState: true } : {}),
      ...runtimeHarnessField(attachment?.runtimeHarness),
    },
    localCredentialIssuer(platform.env().RUNTIME_HANDLE_ISSUER) === 'uts',
    other => owners.pending.disconnect(other)
  );
  owners.pending.keepUploadsOn(ws);
  logControlDiagnostic('workspace_snapshot_capability', {
    sandboxId: platform.sandboxId,
    workspaceId: disk?.owner.workspaceId,
    allocationId: frame.allocationId,
    wrapperId: frame.wrapperId,
    connectionId,
    advertised: frame.workspaceSnapshots === true,
    accepted: workspaceSnapshots,
    reason: freshOnly
      ? 'fresh_allocation_only'
      : workspaceSnapshots
        ? 'accepted'
        : 'not_advertised',
  });
  // Welcome first, then route effects: a re-prepared route resends
  // `session.prepare`, which must not arrive before the welcome.
  owners.wrapper.send(ws, {
    type: 'welcome',
    protocolVersion: CONTROL_PLANE_PROTOCOL_VERSION,
    ...(frame.heartbeatAck ? { heartbeatAck: true } : {}),
    ...(workspaceSnapshots ? { workspaceSnapshots: true } : {}),
    ...(frame.sandboxV1 ? { sandboxV1: true } : {}),
    ...(frame.assistantOutcomeSubtype ? { assistantOutcomeSubtype: true } : {}),
    ...(frame.gitFailureEvidence ? { gitFailureEvidence: true } : {}),
    ...(frame.autoGit ? { autoGit: true } : {}),
  });
  if (frame.processes !== undefined) {
    const reconciliation = reconcileSandboxProcesses(
      db,
      frame.processes,
      Date.now(),
      frame.allocationId
    );
    if (
      reconciliation.adopted.length > 0 ||
      reconciliation.lost.length > 0 ||
      reconciliation.exited.length > 0
    ) {
      logControlDiagnostic('sandbox_v1_inventory_reconciled', {
        sandboxId: platform.sandboxId,
        adopted: reconciliation.adopted.length,
        lost: reconciliation.lost.length,
        exited: reconciliation.exited.length,
        source: 'hello',
      });
    }
  }
  writeRuntimeIdentity(storage.kv, frame.allocationId, {
    kiloCliVersion: attachment?.kiloCliVersion ?? null,
    wrapperVersion: attachment?.wrapperVersion ?? null,
  });
  await platform.dispatch({
    type: 'hello-accepted',
    at: Date.now(),
    allocationId: frame.allocationId,
    connectionId,
    wrapperId: frame.wrapperId,
  });
  if (requiresSandboxV1(db) && hasLiveSandboxProcesses(db))
    await touchActivity(platform, owners, Date.now());
  // Only after the connection is committed may the DO send frames that can
  // produce an immediate reply (a signal can exit the process).
  owners.processes.reconcileWorkspaceProcessSignals(await owners.allocation.read());
  await confirmRepositoryLaunch(storage, frame.allocationId);
  const provider = owners.provider.adapter();
  if (admittedAllocation.providerRef !== null && provider.confirmAdmission) {
    platform.waitUntil(
      provider.confirmAdmission(admittedAllocation.providerRef).catch(() => {
        logControlDiagnostic(
          'provider_admission_cleanup_failed',
          { sandboxId: platform.sandboxId, allocationId: frame.allocationId },
          'warn'
        );
      })
    );
  }
  return;
}

async function readWrapperBillingBlock(
  owners: Pick<FrameOwners, 'provider'>,
  state: AllocationState
): Promise<boolean> {
  return (await owners.provider.adapter().isBillingBlocked?.(state.providerRef)) ?? false;
}

/**
 * Bounds the stored-policy read inside the wrapper's heartbeat
 * acknowledgement deadline. The read runs on the serial queue, so a read that
 * outlived the deadline would hold back the acknowledgement the wrapper
 * watchdog waits for and reconnect a healthy socket. Half the deadline leaves
 * room for the queued acknowledgement itself; a timed-out read stays
 * non-enforcing and is retried on the next cadence.
 */
function billingReadTimeoutMs(env: Env): number {
  const timers = resolveControlPlaneTimers(env as unknown as Record<string, string | undefined>);
  return Math.max(
    1,
    Math.min(
      timers.sandbox.providerStopAttemptMs,
      Math.floor(timers.wrapper.heartbeatAckTimeoutMs / 2)
    )
  );
}

async function captureCommandFailureNote(
  platform: Platform,
  storage: DurableObjectStorage,
  db: FrameDatabase,
  sessionId: string,
  failures: readonly ControlPlaneCommandFailure[] | undefined
): Promise<void> {
  if (failures === undefined || failures.length === 0) return;
  const route = await readRoute(db, sessionId);
  if (route === null) return;
  if (!(await storeCommandFailureNote(storage, sessionId, route.attemptId, failures))) return;
  for (const failure of failures) {
    logControlDiagnostic('command_failure_noted', {
      sandboxId: platform.sandboxId,
      sessionId,
      kind: failure.kind,
      index: failure.index,
      exitCode: failure.exitCode,
      terminationReason: failure.terminationReason,
      elapsedMs: failure.elapsedMs,
      ...commandFailureDiagnostic(failure),
    });
  }
}

/** Each wrapper socket's history reader; its discovery cache must never serve another socket. */
const workspaceHistoryReaders = new WeakMap<
  WebSocket,
  ReturnType<typeof createWorkspaceHistoryReader>
>();

function workspaceHistoryReader(platform: Platform, ws: WebSocket) {
  let reader = workspaceHistoryReaders.get(ws);
  if (!reader) {
    reader = createWorkspaceHistoryReader((route, target) =>
      readWorkspaceHistorySessions(getPgDb(platform.env()), route, target)
    );
    workspaceHistoryReaders.set(ws, reader);
  }
  return reader;
}
