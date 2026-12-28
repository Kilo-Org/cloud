import {
  KILO_CLI_VERSION_HEADER,
  WRAPPER_VERSION_HEADER,
  RUNTIME_HARNESS_HEADER,
  type RuntimeHarness,
  WORKTREE_RUNTIME_HEADER,
  WORKTREE_RUNTIME_VERSION,
  WORKSPACE_CONFIGURATION_HEADER,
  WORKSPACE_CONFIGURATION_VERSION,
  FRESH_ALLOCATION_HEADER,
  FRESH_ALLOCATION_VERSION,
  RUNTIME_INSTRUCTIONS_HEADER,
  RUNTIME_INSTRUCTIONS_VERSION,
  RUNTIME_WEB_SEARCH_HEADER,
  RUNTIME_WEB_SEARCH_VERSION,
  REVIEW_PUBLICATION_HEADER,
  REVIEW_PUBLICATION_VERSION,
  REVIEW_BASE_BRANCH_HEADER,
  REVIEW_BASE_BRANCH_VERSION,
  REVIEW_EXPECTED_HEAD_HEADER,
  REVIEW_EXPECTED_HEAD_VERSION,
} from '../../../src/shared/control-plane-runtime-contract.js';
import {
  CONTROL_PLANE_PROTOCOL_VERSION,
  controlPlaneWrapperFrameSchema,
  type ControlPlaneWrapperFrame,
} from '../../../src/shared/control-plane-protocol.js';
import type {
  ControlDiagnosticReporter,
  NativeConnectionPhase,
} from '../../../src/shared/control-diagnostics.js';
import type { ControlPlaneTimers } from '../../../src/shared/control-plane-timers.js';
import { redactSecrets } from '../redact-output.js';
import {
  CLOUD_WAKEUP_HEADER,
  CLOUD_WAKEUP_CAPABILITY,
  CLOUD_WAKEUP_STATE_HEADER,
  CLOUD_WAKEUP_STATE_CAPABILITY,
} from '../../../src/shared/cloud-wakeup.js';

/** Spec §7 Connection: the bounded outbound buffer holds at most this many frames. */
export const CONTROL_PLANE_OUTBOX_MAX_FRAMES = 1_000;
/** Spec §7 Connection: the bounded outbound buffer holds at most this many bytes. */
export const CONTROL_PLANE_OUTBOX_MAX_BYTES = 8 * 1024 * 1024;

const RECONNECT_JITTER_DIVISOR = 4;

/**
 * Older Workers reject unknown hello fields with their strict frame schema, so a
 * capability-bearing hello is retried with the previous capability set first,
 * then with older sets and finally the bare hello every supported Worker accepts.
 * The first retry keeps every capability and field of the immediately preceding
 * release, including `autoGit`, `sandboxV1` and the process inventory, and drops
 * only `sandboxTerminals`, so a rollback to the merge-base Worker does not shut
 * the wrapper down. The next retry drops `autoGit`, then `gitFailureEvidence`,
 * the outcome subtype, then `sandboxV1` and its process inventory, then
 * `supportsGitSigning`, so older Workers keep worktree Git, transfers, previews
 * and startup commands. The process inventory exists only beside `sandboxV1`, so
 * older sets omit it.
 */
const FALLBACK_HELLO_CAPABILITIES = [
  {
    heartbeatAck: true,
    workspaceSnapshots: true,
    redactsNamedSecrets: true,
    // The merge-base Worker accepts everything but `sandboxTerminals`.
    assistantOutcomeSubtype: true,
    gitFailureEvidence: true,
    autoGit: true,
    installsSkillsSh: true,
    startCommands: true,
    worktreeGit: true,
    transferGrants: true,
    previewTunnel: true,
    supportsGitSigning: true,
    sandboxV1: true,
  },
  {
    heartbeatAck: true,
    workspaceSnapshots: true,
    redactsNamedSecrets: true,
    // A Worker built before `autoGit` keeps `gitFailureEvidence` and the outcome subtype.
    assistantOutcomeSubtype: true,
    gitFailureEvidence: true,
    installsSkillsSh: true,
    startCommands: true,
    worktreeGit: true,
    transferGrants: true,
    previewTunnel: true,
    supportsGitSigning: true,
    sandboxV1: true,
  },
  {
    heartbeatAck: true,
    workspaceSnapshots: true,
    redactsNamedSecrets: true,
    // A Worker built before `gitFailureEvidence` still has the outcome subtype;
    // keep it so that rollback target can reconnect.
    assistantOutcomeSubtype: true,
    installsSkillsSh: true,
    startCommands: true,
    worktreeGit: true,
    transferGrants: true,
    previewTunnel: true,
    supportsGitSigning: true,
    sandboxV1: true,
  },
  {
    heartbeatAck: true,
    workspaceSnapshots: true,
    redactsNamedSecrets: true,
    // A Worker built before the outcome subtype still has the workspace-first
    // runtime; keep it so that rollback target can reconnect.
    installsSkillsSh: true,
    startCommands: true,
    worktreeGit: true,
    transferGrants: true,
    previewTunnel: true,
    supportsGitSigning: true,
    sandboxV1: true,
  },
  {
    heartbeatAck: true,
    workspaceSnapshots: true,
    redactsNamedSecrets: true,
    installsSkillsSh: true,
    startCommands: true,
    worktreeGit: true,
    transferGrants: true,
    previewTunnel: true,
    supportsGitSigning: true,
  },
  {
    heartbeatAck: true,
    workspaceSnapshots: true,
    redactsNamedSecrets: true,
    installsSkillsSh: true,
    startCommands: true,
    worktreeGit: true,
    transferGrants: true,
    previewTunnel: true,
  },
  {
    heartbeatAck: true,
    workspaceSnapshots: true,
    redactsNamedSecrets: true,
    installsSkillsSh: true,
  },
  { heartbeatAck: true, redactsNamedSecrets: true, installsSkillsSh: true },
  {},
] as const;

/**
 * Spec §7 Connection: events are evicted first, then display-only route progress. Route
 * transitions, outcomes and request results are never evicted; at capacity the newest is rejected.
 */
type OutboxKind = 'event' | 'progress' | 'bulk' | 'critical';

const OUTBOX_EVICTABLE_BY: Record<OutboxKind, readonly OutboxKind[]> = {
  event: ['bulk', 'event'],
  progress: ['bulk', 'event', 'progress'],
  bulk: ['bulk'],
  critical: ['bulk', 'event', 'progress'],
};

function outboxKindOf(frame: ControlPlaneWrapperFrame): OutboxKind {
  if (frame.type === 'session.events') return 'event';
  if (frame.type === 'session.progress') return 'progress';
  // Bulk runtime data is evictable before any state or request frame, so a
  // busy stdout or file transfer can never delay a heartbeat or a control
  // request.
  if (frame.type === 'sandbox.process.output' || frame.type === 'sandbox.file.data') return 'bulk';
  return 'critical';
}

type WebSocketWithHeadersCtor = new (
  url: string,
  options?: { headers?: Record<string, string>; proxy?: string }
) => WebSocket;

export type ControlPlaneHeartbeat = {
  active: boolean;
  degraded: boolean;
  workspaceBusy?: boolean;
  /** Live-process inventory, sent only on a `sandboxV1` connection. */
  processes?: Array<{ processId: string; status: 'running' | 'exited' }>;
};

/** The live connection phase, derived from the shared tuple so it cannot drift. */
export type ControlPlaneConnectionPhase = NativeConnectionPhase;

export type ControlPlaneConnectionSnapshot = {
  phase: ControlPlaneConnectionPhase;
  attempt: number;
  outboxBytes: number;
};

export type ControlPlaneConnectionOptions = {
  url: string;
  credential: string;
  proxyUrl?: string;
  allocationId: string;
  timers: ControlPlaneTimers;
  snapshotRestoreConfirmed?: true;
  wrapperId?: string;
  /** Sent as an upgrade header so the Worker can attribute runs to Kilo v1 or v2. */
  runtimeHarness?: RuntimeHarness;
  runtimeVersions?: { kiloCliVersion: string | null; wrapperVersion: string };
  log?: (message: string) => void;
  getHeartbeat?: () => ControlPlaneHeartbeat;
  /** The live-process inventory sent once in the first hello. */
  getProcesses?: () => Array<{ processId: string; status: 'running' | 'exited' }>;
  onFrame?: (frame: ControlPlaneWrapperFrame) => void;
  onShutdown?: (reason: string | undefined) => void;
  onConnected?: () => void;
  onDisconnected?: (reason: string) => void;
  random?: () => number;
  outboxMaxFrames?: number;
  outboxMaxBytes?: number;
  onNativeDiagnostic?: ControlDiagnosticReporter;
};

export type ControlPlaneConnection = {
  /** The wrapper identity advertised in `hello` (B10 terminal records). */
  readonly wrapperId: string;
  /** The live phase, reconnect attempt and buffered bytes, without a recount. */
  snapshot(): ControlPlaneConnectionSnapshot;
  /**
   * True when the current socket accepted the full hello, including the
   * `transferGrants` capability. A fallback hello means renewal is unavailable.
   */
  supportsTransferGrants(): boolean;
  /** True when the Worker negotiated the workspace-first runtime. */
  supportsSandboxV1(): boolean;
  /**
   * True when the welcome echoed the wrapper's `assistantOutcomeSubtype`
   * capability, so the outcome may carry the bounded native subtype.
   */
  supportsAssistantOutcomeSubtype(): boolean;
  /**
   * True when the welcome echoed the wrapper's `gitFailureEvidence` capability,
   * so a `session.failed` may carry the git classifier's closed evidence.
   */
  supportsGitFailureEvidence(): boolean;
  /**
   * True when the welcome echoed the wrapper's `autoGit` capability, so the
   * automatic-git fields and the outcome branch may be sent.
   */
  supportsAutoGit(): boolean;
  start(): void;
  send(frame: ControlPlaneWrapperFrame): void;
  sendWakeupRequest(frame: Extract<ControlPlaneWrapperFrame, { type: 'wakeup.request' }>): boolean;
  recycle(): void;
  close(): void;
};

/**
 * Spec §7 Connection: exponential backoff from `reconnectBackoffMinMs` to
 * `reconnectBackoffMaxMs`, plus jitter, for every reconnect attempt.
 */
export function controlPlaneReconnectDelayMs(
  timers: ControlPlaneTimers,
  attempt: number,
  random: () => number
): number {
  const min = timers.wrapper.reconnectBackoffMinMs;
  const max = timers.wrapper.reconnectBackoffMaxMs;
  const base = Math.min(max, min * 2 ** Math.max(0, attempt - 1));
  const jitter = Math.floor(random() * Math.max(1, Math.floor(min / RECONNECT_JITTER_DIVISOR)));
  return base + jitter;
}

function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function toText(data: unknown): string | undefined {
  if (typeof data === 'string') return data;
  if (data instanceof ArrayBuffer) return new TextDecoder().decode(data);
  if (ArrayBuffer.isView(data)) return new TextDecoder().decode(data);
  return undefined;
}

export function createControlPlaneConnection(
  options: ControlPlaneConnectionOptions
): ControlPlaneConnection {
  const log = options.log ?? ((): void => undefined);
  const random = options.random ?? Math.random;
  const wrapperId = options.wrapperId ?? crypto.randomUUID();
  const maxFrames = options.outboxMaxFrames ?? CONTROL_PLANE_OUTBOX_MAX_FRAMES;
  const maxBytes = options.outboxMaxBytes ?? CONTROL_PLANE_OUTBOX_MAX_BYTES;
  const WebSocketWithHeaders = WebSocket as unknown as WebSocketWithHeadersCtor;

  type Phase = ControlPlaneConnectionPhase;
  type OutboxEntry = {
    serialized: string;
    bytes: number;
    kind: OutboxKind;
    /**
     * Only an outcome that carries the native subtype keeps its frame: the
     * receiving connection decides whether the field survives the replay.
     * Every other entry keeps only the serialized string.
     */
    outcome?: Extract<ControlPlaneWrapperFrame, { type: 'session.outcome' }>;
  };

  let phase: Phase = 'idle';
  let socket: WebSocket | null = null;
  let attempt = 0;
  let reconnectTimer: ReturnType<typeof setTimeout> | undefined;
  let heartbeatTimer: ReturnType<typeof setInterval> | undefined;
  let ackTimer: ReturnType<typeof setTimeout> | undefined;
  let negotiationTimer: ReturnType<typeof setTimeout> | undefined;
  let handshakeTimer: ReturnType<typeof setTimeout> | undefined;
  let heartbeatAck = false;
  /** When the heartbeat interval last ran, on the monotonic clock. */
  let lastTickAt = 0;
  let helloTransferGrants = false;
  let transferGrantsSupported = false;
  let sandboxV1Supported = false;
  let assistantOutcomeSubtypeSupported = false;
  let gitFailureEvidenceSupported = false;
  let autoGitSupported = false;
  const outbox: OutboxEntry[] = [];
  let outboxBytes = 0;
  let droppedEvents = 0;
  // One native stderr line per disconnected episode. `welcome` arms the next.
  let disconnectEpisodeReported = false;

  function reportSocketLine(phase: 'closed' | 'connect_attempt' | 'hello_rejected'): void {
    try {
      options.onNativeDiagnostic?.('control.socket', {
        phase,
        ...(phase === 'connect_attempt' ? { ok: false } : {}),
        allocationId: options.allocationId,
        wrapperInstanceId: wrapperId,
      });
    } catch {
      // The projector must never disturb the connection.
    }
  }

  function reportDisconnectEpisode(phase: 'closed' | 'connect_attempt'): void {
    if (disconnectEpisodeReported) return;
    disconnectEpisodeReported = true;
    reportSocketLine(phase);
  }

  function exceedsCapacity(frames: number, bytes: number): boolean {
    return frames > maxFrames || bytes > maxBytes;
  }

  function enqueue(frame: ControlPlaneWrapperFrame, serialized: string): void {
    const kind = outboxKindOf(frame);
    const bytes = Buffer.byteLength(serialized);
    const evictable = OUTBOX_EVICTABLE_BY[kind];
    let keptFrames = 1;
    let keptBytes = bytes;
    for (const entry of outbox) {
      if (evictable.includes(entry.kind)) continue;
      keptFrames += 1;
      keptBytes += entry.bytes;
    }
    if (exceedsCapacity(keptFrames, keptBytes)) {
      if (kind === 'event') droppedEvents += 1;
      log(`control-plane outbox rejected the newest ${frame.type} frame at capacity`);
      return;
    }
    for (const victim of evictable) {
      while (exceedsCapacity(outbox.length + 1, outboxBytes + bytes)) {
        const index = outbox.findIndex(entry => entry.kind === victim);
        if (index < 0) break;
        const [removed] = outbox.splice(index, 1);
        if (!removed) break;
        outboxBytes -= removed.bytes;
        if (removed.kind === 'event') droppedEvents += 1;
      }
    }
    const outcome = frame.type === 'session.outcome' ? frame : undefined;
    outbox.push({ serialized, bytes, kind, ...(outcome === undefined ? {} : { outcome }) });
    outboxBytes += bytes;
  }

  /**
   * One frame serialized for the receiving connection. An outcome keeps only the
   * fields the welcome echoed: the bounded native subtype needs
   * `assistantOutcomeSubtype`, and the observed branch needs `autoGit`. An old
   * Worker's strict parser therefore never rejects the frame. Every other frame
   * is unchanged.
   */
  function serializeForCapability(frame: ControlPlaneWrapperFrame): string {
    if (frame.type !== 'session.outcome') return JSON.stringify(frame);
    const subtypeSupported =
      assistantOutcomeSubtypeSupported || frame.assistantUnknownSubtype === undefined;
    const branchSupported =
      autoGitSupported || (frame.branch === undefined && frame.branchRepoFullName === undefined);
    if (subtypeSupported && branchSupported) return JSON.stringify(frame);
    const withoutUnsupported = { ...frame };
    if (!subtypeSupported) delete withoutUnsupported.assistantUnknownSubtype;
    if (!branchSupported) {
      delete withoutUnsupported.branch;
      delete withoutUnsupported.branchRepoFullName;
    }
    return JSON.stringify(withoutUnsupported);
  }

  function write(target: WebSocket, serialized: string): boolean {
    if (target.readyState !== WebSocket.OPEN) {
      reconnectSocket(target, 'socket not open');
      return false;
    }
    try {
      target.send(serialized);
      return true;
    } catch {
      reconnectSocket(target, 'send failed');
      return false;
    }
  }

  function writeRaw(target: WebSocket, frame: ControlPlaneWrapperFrame): boolean {
    return write(target, JSON.stringify(frame));
  }

  function flushOutbox(target: WebSocket): boolean {
    if (droppedEvents > 0) {
      if (!writeRaw(target, { type: 'events_dropped', dropped: droppedEvents })) return false;
      droppedEvents = 0;
    }
    while (outbox.length > 0) {
      const entry = outbox[0];
      if (!entry) break;
      const serialized =
        entry.outcome === undefined || (assistantOutcomeSubtypeSupported && autoGitSupported)
          ? entry.serialized
          : serializeForCapability(entry.outcome);
      if (!write(target, serialized)) return false;
      outbox.shift();
      outboxBytes -= entry.bytes;
    }
    return true;
  }

  function stopHandshake(): void {
    clearTimeout(handshakeTimer);
    handshakeTimer = undefined;
  }

  function stopHeartbeat(): void {
    heartbeatAck = false;
    clearTimeout(ackTimer);
    ackTimer = undefined;
    clearTimeout(negotiationTimer);
    negotiationTimer = undefined;
    if (heartbeatTimer !== undefined) {
      clearInterval(heartbeatTimer);
      heartbeatTimer = undefined;
    }
  }

  function armNegotiationFallback(target: WebSocket, index: number): void {
    negotiationTimer = setTimeout(() => {
      if (socket !== target || phase !== 'awaiting_welcome') return;
      negotiationTimer = undefined;
      const capabilities = FALLBACK_HELLO_CAPABILITIES[index] ?? {};
      helloTransferGrants = 'transferGrants' in capabilities;
      const processes = 'sandboxV1' in capabilities ? (options.getProcesses?.() ?? []) : [];
      if (
        !writeRaw(target, {
          type: 'hello',
          wrapperId,
          allocationId: options.allocationId,
          protocolVersion: CONTROL_PLANE_PROTOCOL_VERSION,
          ...capabilities,
          ...(options.snapshotRestoreConfirmed ? { snapshotRestoreConfirmed: true } : {}),
          ...(processes.length === 0 ? {} : { processes }),
        })
      )
        return;
      if (index + 1 < FALLBACK_HELLO_CAPABILITIES.length) armNegotiationFallback(target, index + 1);
    }, options.timers.wrapper.heartbeatNegotiationMs);
  }

  function armAckDeadline(target: WebSocket): void {
    clearTimeout(ackTimer);
    const deadline = setTimeout(() => {
      if (ackTimer !== deadline || socket !== target || phase !== 'connected' || !heartbeatAck)
        return;
      if (stalled()) {
        resumeAfterStall(target);
        return;
      }
      reconnectSocket(target, 'heartbeat acknowledgement timeout');
    }, options.timers.wrapper.heartbeatAckTimeoutMs);
    ackTimer = deadline;
  }

  /**
   * The wrapper's own event loop did not run for over two heartbeat intervals: the container was
   * paused (a local snapshot freezes it) or the process was blocked. No heartbeat went out in that
   * time, so a missing acknowledgement says nothing about the peer, and reconnecting would void a
   * capture that is about to finish.
   */
  function stalled(): boolean {
    return performance.now() - lastTickAt > options.timers.wrapper.heartbeatIntervalMs * 2;
  }

  function resumeAfterStall(target: WebSocket): void {
    lastTickAt = performance.now();
    log('control-plane event loop stalled; the peer gets a fresh acknowledgement window');
    armAckDeadline(target);
  }

  function startHeartbeat(
    target: WebSocket,
    acknowledged: boolean,
    workspaceSnapshots: boolean,
    sandboxV1: boolean
  ): void {
    stopHeartbeat();
    heartbeatAck = acknowledged;
    lastTickAt = performance.now();
    if (heartbeatAck) armAckDeadline(target);
    heartbeatTimer = setInterval(() => {
      if (socket !== target || phase !== 'connected') return;
      const resumed = heartbeatAck && stalled();
      const heartbeat = options.getHeartbeat?.() ?? { active: false, degraded: false };
      const sent = writeRaw(target, {
        type: 'heartbeat',
        active: heartbeat.active,
        ...(workspaceSnapshots ? { workspaceBusy: heartbeat.workspaceBusy ?? false } : {}),
        ...(sandboxV1 && heartbeat.processes !== undefined
          ? { processes: heartbeat.processes }
          : {}),
        degraded: heartbeat.degraded,
      });
      // A failed write has already scheduled a reconnect, so the old socket gets no new window.
      if (resumed && sent) resumeAfterStall(target);
      else lastTickAt = performance.now();
    }, options.timers.wrapper.heartbeatIntervalMs);
  }

  function scheduleReconnect(): void {
    if (phase === 'closed') return;
    attempt += 1;
    const delay = controlPlaneReconnectDelayMs(options.timers, attempt, random);
    log(`control-plane reconnect in ${delay}ms (attempt ${attempt})`);
    const pending = setTimeout(() => {
      if (reconnectTimer !== pending) return;
      reconnectTimer = undefined;
      connect();
    }, delay);
    reconnectTimer = pending;
  }

  function detachAndReconnect(): void {
    const wasConnected = phase === 'connected';
    attempt = 0;
    stopHandshake();
    stopHeartbeat();
    helloTransferGrants = false;
    transferGrantsSupported = false;
    sandboxV1Supported = false;
    assistantOutcomeSubtypeSupported = false;
    gitFailureEvidenceSupported = false;
    autoGitSupported = false;
    const previous = socket;
    socket = null;
    phase = 'idle';
    if (previous) {
      try {
        previous.close(1000, 'recycle');
      } catch {
        // Already closing.
      }
    }
    if (wasConnected) options.onDisconnected?.('connection recycled');
    connect();
  }

  function onSocketEnd(target: WebSocket, reason: string): void {
    if (socket !== target) return;
    const wasConnected = phase === 'connected';
    const wasConnecting = phase === 'connecting' || phase === 'awaiting_welcome';
    socket = null;
    stopHandshake();
    stopHeartbeat();
    helloTransferGrants = false;
    transferGrantsSupported = false;
    sandboxV1Supported = false;
    assistantOutcomeSubtypeSupported = false;
    gitFailureEvidenceSupported = false;
    autoGitSupported = false;
    if (phase === 'closed') return;
    if (wasConnected) reportDisconnectEpisode('closed');
    else if (wasConnecting) reportDisconnectEpisode('connect_attempt');
    phase = 'idle';
    if (wasConnected) options.onDisconnected?.(reason);
    scheduleReconnect();
  }

  function reconnectSocket(target: WebSocket, reason: string): void {
    if (socket !== target) return;
    log(`control-plane socket ended: ${reason}`);
    onSocketEnd(target, reason);
    try {
      target.close(1000, reason);
    } catch {
      log('control-plane failed socket close failed');
    }
  }

  function onMessage(target: WebSocket, event: MessageEvent): void {
    if (socket !== target || phase === 'closed') return;
    const text = toText(event.data);
    if (text === undefined) return;
    let parsed: unknown;
    try {
      parsed = JSON.parse(text);
    } catch {
      return;
    }
    const result = controlPlaneWrapperFrameSchema.safeParse(parsed);
    if (!result.success) {
      log('control-plane ignored an invalid frame');
      return;
    }
    const frame = result.data;
    if (frame.type === 'welcome') {
      if (phase !== 'awaiting_welcome') return;
      stopHandshake();
      transferGrantsSupported = helloTransferGrants;
      sandboxV1Supported = frame.sandboxV1 === true;
      assistantOutcomeSubtypeSupported = frame.assistantOutcomeSubtype === true;
      gitFailureEvidenceSupported = frame.gitFailureEvidence === true;
      autoGitSupported = frame.autoGit === true;
      // The capability decides how a buffered outcome is replayed, so it must be
      // current before the outbox flush.
      if (!flushOutbox(target)) return;
      phase = 'connected';
      disconnectEpisodeReported = false;
      attempt = 0;
      startHeartbeat(
        target,
        frame.heartbeatAck === true,
        frame.workspaceSnapshots === true,
        sandboxV1Supported
      );
      options.onConnected?.();
      return;
    }
    if (frame.type === 'heartbeat_ack') {
      if (phase === 'connected' && heartbeatAck) armAckDeadline(target);
      return;
    }
    if (frame.type === 'shutdown') {
      close();
      if (frame.reason === 'hello_rejected') reportSocketLine('hello_rejected');
      options.onShutdown?.(frame.reason);
      return;
    }
    options.onFrame?.(frame);
  }

  function connect(): void {
    if (phase === 'closed') return;
    phase = 'connecting';
    helloTransferGrants = false;
    transferGrantsSupported = false;
    sandboxV1Supported = false;
    assistantOutcomeSubtypeSupported = false;
    gitFailureEvidenceSupported = false;
    autoGitSupported = false;
    let target: WebSocket;
    try {
      target = new WebSocketWithHeaders(options.url, {
        proxy: options.proxyUrl,
        headers: {
          Authorization: `Bearer ${options.credential}`,
          [WORKTREE_RUNTIME_HEADER]: WORKTREE_RUNTIME_VERSION,
          [WORKSPACE_CONFIGURATION_HEADER]: WORKSPACE_CONFIGURATION_VERSION,
          [FRESH_ALLOCATION_HEADER]: FRESH_ALLOCATION_VERSION,
          [RUNTIME_INSTRUCTIONS_HEADER]: RUNTIME_INSTRUCTIONS_VERSION,
          [RUNTIME_WEB_SEARCH_HEADER]: RUNTIME_WEB_SEARCH_VERSION,
          [REVIEW_PUBLICATION_HEADER]: REVIEW_PUBLICATION_VERSION,
          [REVIEW_BASE_BRANCH_HEADER]: REVIEW_BASE_BRANCH_VERSION,
          [REVIEW_EXPECTED_HEAD_HEADER]: REVIEW_EXPECTED_HEAD_VERSION,
          ...(options.runtimeHarness === 'kilo2'
            ? {
                [CLOUD_WAKEUP_HEADER]: CLOUD_WAKEUP_CAPABILITY,
                [CLOUD_WAKEUP_STATE_HEADER]: CLOUD_WAKEUP_STATE_CAPABILITY,
              }
            : {}),
          ...(options.runtimeHarness ? { [RUNTIME_HARNESS_HEADER]: options.runtimeHarness } : {}),
          ...(options.runtimeVersions?.kiloCliVersion
            ? { [KILO_CLI_VERSION_HEADER]: options.runtimeVersions.kiloCliVersion }
            : {}),
          ...(options.runtimeVersions
            ? { [WRAPPER_VERSION_HEADER]: options.runtimeVersions.wrapperVersion }
            : {}),
        },
      });
    } catch (error) {
      // The reason can embed the proxy URL, so strip its credentials first.
      log(`control-plane connection failed: ${redactSecrets(messageOf(error))}`);
      reportDisconnectEpisode('connect_attempt');
      phase = 'idle';
      scheduleReconnect();
      return;
    }
    socket = target;
    const deadline = setTimeout(() => {
      if (
        handshakeTimer !== deadline ||
        socket !== target ||
        (phase !== 'connecting' && phase !== 'awaiting_welcome')
      )
        return;
      reconnectSocket(target, 'handshake timeout');
    }, options.timers.wrapper.handshakeMs);
    handshakeTimer = deadline;
    target.onopen = () => {
      if (socket !== target || phase !== 'connecting') return;
      phase = 'awaiting_welcome';
      helloTransferGrants = true;
      const processes = options.getProcesses?.() ?? [];
      if (
        !writeRaw(target, {
          type: 'hello',
          wrapperId,
          allocationId: options.allocationId,
          protocolVersion: CONTROL_PLANE_PROTOCOL_VERSION,
          heartbeatAck: true,
          workspaceSnapshots: true,
          ...(options.snapshotRestoreConfirmed ? { snapshotRestoreConfirmed: true } : {}),
          redactsNamedSecrets: true,
          assistantOutcomeSubtype: true,
          gitFailureEvidence: true,
          autoGit: true,
          installsSkillsSh: true,
          startCommands: true,
          worktreeGit: true,
          transferGrants: true,
          previewTunnel: true,
          supportsGitSigning: true,
          sandboxV1: true,
          sandboxTerminals: true,
          ...(processes.length === 0 ? {} : { processes }),
        })
      )
        return;
      armNegotiationFallback(target, 0);
    };
    target.onmessage = event => onMessage(target, event);
    target.onclose = () => onSocketEnd(target, 'connection closed');
    target.onerror = () => reconnectSocket(target, 'connection error');
  }

  function start(): void {
    if (phase !== 'idle' || reconnectTimer !== undefined) return;
    connect();
  }

  function send(frame: ControlPlaneWrapperFrame): void {
    if (phase === 'closed') return;
    if (phase === 'connected' && socket !== null) {
      let serialized: string;
      try {
        serialized = serializeForCapability(frame);
      } catch {
        return;
      }
      if (write(socket, serialized)) return;
    }
    let serialized: string;
    try {
      serialized = JSON.stringify(frame);
    } catch {
      return;
    }
    enqueue(frame, serialized);
  }

  function sendWakeupRequest(
    frame: Extract<ControlPlaneWrapperFrame, { type: 'wakeup.request' }>
  ): boolean {
    return phase === 'connected' && socket !== null && writeRaw(socket, frame);
  }

  function recycle(): void {
    if (phase === 'closed') return;
    if (reconnectTimer !== undefined) {
      clearTimeout(reconnectTimer);
      reconnectTimer = undefined;
    }
    detachAndReconnect();
  }

  function close(): void {
    if (phase === 'closed') return;
    phase = 'closed';
    helloTransferGrants = false;
    transferGrantsSupported = false;
    sandboxV1Supported = false;
    assistantOutcomeSubtypeSupported = false;
    gitFailureEvidenceSupported = false;
    autoGitSupported = false;
    if (reconnectTimer !== undefined) {
      clearTimeout(reconnectTimer);
      reconnectTimer = undefined;
    }
    stopHandshake();
    stopHeartbeat();
    const current = socket;
    socket = null;
    if (current) {
      try {
        current.close(1000, 'closed');
      } catch {
        // Already closing.
      }
    }
  }

  return {
    wrapperId,
    snapshot: () => ({ phase, attempt, outboxBytes }),
    supportsTransferGrants: () => transferGrantsSupported,
    supportsSandboxV1: () => sandboxV1Supported,
    supportsAssistantOutcomeSubtype: () => assistantOutcomeSubtypeSupported,
    supportsGitFailureEvidence: () => gitFailureEvidenceSupported,
    supportsAutoGit: () => autoGitSupported,
    start,
    send,
    sendWakeupRequest,
    recycle,
    close,
  };
}
