import {
  FRESH_ALLOCATION_HEADER,
  FRESH_ALLOCATION_VERSION,
  RUNTIME_HARNESS_HEADER,
  RUNTIME_INSTRUCTIONS_HEADER,
  RUNTIME_INSTRUCTIONS_VERSION,
  RUNTIME_WEB_SEARCH_HEADER,
  RUNTIME_WEB_SEARCH_VERSION,
  REVIEW_PUBLICATION_HEADER,
  REVIEW_PUBLICATION_VERSION,
  REVIEW_EXPECTED_HEAD_HEADER,
  REVIEW_EXPECTED_HEAD_VERSION,
  REVIEW_BASE_BRANCH_HEADER,
  REVIEW_BASE_BRANCH_VERSION,
  WORKSPACE_CONFIGURATION_HEADER,
  WORKSPACE_CONFIGURATION_VERSION,
  WORKTREE_RUNTIME_HEADER,
  WORKTREE_RUNTIME_VERSION,
} from '../../../src/shared/control-plane-runtime-contract.js';
import {
  CLOUD_WAKEUP_CAPABILITY,
  CLOUD_WAKEUP_HEADER,
  CLOUD_WAKEUP_STATE_CAPABILITY,
  CLOUD_WAKEUP_STATE_HEADER,
} from '../../../src/shared/cloud-wakeup.js';
import {
  KILO_CLI_VERSION_HEADER,
  WRAPPER_VERSION_HEADER,
} from '../../../src/shared/control-plane-runtime-contract.js';
import { SELF } from 'cloudflare:test';
import {
  CONTROL_PLANE_PROTOCOL_VERSION,
  controlPlaneWrapperFrameSchema,
  type ControlPlaneWrapperFrame,
} from '../../../src/shared/control-plane-protocol.js';
import { INTEGRATION_WAIT_TIMEOUT_MS } from '../wait-for.js';

export type FakeWrapperConnectInput = {
  sandboxId: string;
  credential: string;
  path?: string;
  runtimeContract?: 'legacy' | 'worktree';
  workspaceConfiguration?: boolean;
  freshAllocation?: boolean;
  runtimeInstructions?: boolean;
  runtimeWebSearch?: boolean;
  /** Advertise review-publication target support on the upgrade. */
  reviewPublication?: boolean;
  /** Advertise review expected-head commit support on the upgrade. */
  reviewExpectedHead?: boolean;
  reviewBaseBranch?: boolean;
  cloudWakeups?: boolean;
  cloudWakeupState?: boolean;
  /** Raw `x-kilo-runtime-harness` value, so a test can also send an unknown one. */
  runtimeHarness?: string;
  kiloCliVersion?: string;
  wrapperVersion?: string;
};

export type FakeWrapperHelloInput = {
  wrapperId: string;
  allocationId: string;
  protocolVersion?: number;
  redactsNamedSecrets?: boolean;
  installsSkillsSh?: boolean;
  workspaceSnapshots?: boolean;
  snapshotRestoreConfirmed?: boolean;
  /** The retired capability sent by wrappers built before workspace snapshots. */
  sessionSnapshots?: boolean;
  startCommands?: boolean;
  worktreeGit?: boolean;
  previewTunnel?: boolean;
  /** Negotiate personal commit signing (the pre-signing wrapper omits it). */
  supportsGitSigning?: boolean;
  /** Advertise the workspace-first runtime. */
  sandboxV1?: boolean;
  /** Advertise sandbox v1 terminals. */
  sandboxTerminals?: boolean;
  /** Advertise the bounded native subtype in a `session.outcome`. */
  assistantOutcomeSubtype?: boolean;
  /** Advertise the automatic-git fields and the outcome branch. */
  autoGit?: boolean;
  /** Advertise the git classifier evidence in `session.failed`. */
  gitFailureEvidence?: boolean;
  /** Live-process inventory reported with the handshake. */
  processes?: Array<{ processId: string; status: 'running' | 'exited' }>;
};

export type FakeNativeEvent = {
  type: string;
  properties: Record<string, unknown>;
  timestamp?: string;
};

/**
 * A synthetic peer for the control-plane wrapper socket. It speaks the V2 frame
 * protocol directly so integration tests can drive the Sandbox DO without a
 * container or the real wrapper.
 */
export class FakeWrapper {
  private readonly messages: ControlPlaneWrapperFrame[] = [];
  private readonly frameWaiters: Array<(frame: ControlPlaneWrapperFrame | null) => void> = [];
  private readonly closeWaiters: Array<(code: number) => void> = [];
  private readonly listeners = new Set<(frame: ControlPlaneWrapperFrame) => void>();
  private readonly unparsed: string[] = [];
  private closeCode: number | null = null;
  private received = 0;

  private constructor(private readonly socket: WebSocket) {
    socket.addEventListener('message', event => {
      const text = typeof event.data === 'string' ? event.data : String(event.data);
      let frame: ControlPlaneWrapperFrame;
      try {
        frame = controlPlaneWrapperFrameSchema.parse(JSON.parse(text));
      } catch {
        // A frame the Worker produced outside the protocol would otherwise
        // vanish. Keep it so a test can assert the Worker never did that.
        this.unparsed.push(text);
        return;
      }
      this.received += 1;
      for (const listener of this.listeners) listener(frame);
      const waiter = this.frameWaiters.shift();
      if (waiter) waiter(frame);
      else this.messages.push(frame);
    });
    socket.addEventListener('close', event => {
      this.closeCode = event.code;
      const waiter = this.frameWaiters.shift();
      if (waiter) waiter(null);
      for (const resolve of this.closeWaiters.splice(0)) resolve(event.code);
    });
    socket.addEventListener('error', () => undefined);
  }

  static async connect(input: FakeWrapperConnectInput): Promise<FakeWrapper> {
    const path = input.path ?? `/sandbox-control-v2/${encodeURIComponent(input.sandboxId)}`;
    const response = await SELF.fetch(`http://worker.test${path}`, {
      headers: {
        Upgrade: 'websocket',
        Authorization: `Bearer ${input.credential}`,
        ...(input.runtimeContract === 'legacy'
          ? {}
          : { [WORKTREE_RUNTIME_HEADER]: WORKTREE_RUNTIME_VERSION }),
        ...(input.workspaceConfiguration
          ? { [WORKSPACE_CONFIGURATION_HEADER]: WORKSPACE_CONFIGURATION_VERSION }
          : {}),
        ...(input.freshAllocation ? { [FRESH_ALLOCATION_HEADER]: FRESH_ALLOCATION_VERSION } : {}),
        ...(input.runtimeInstructions
          ? { [RUNTIME_INSTRUCTIONS_HEADER]: RUNTIME_INSTRUCTIONS_VERSION }
          : {}),
        ...(input.runtimeWebSearch
          ? { [RUNTIME_WEB_SEARCH_HEADER]: RUNTIME_WEB_SEARCH_VERSION }
          : {}),
        ...(input.reviewPublication
          ? { [REVIEW_PUBLICATION_HEADER]: REVIEW_PUBLICATION_VERSION }
          : {}),
        ...(input.reviewExpectedHead
          ? { [REVIEW_EXPECTED_HEAD_HEADER]: REVIEW_EXPECTED_HEAD_VERSION }
          : {}),
        ...(input.reviewBaseBranch
          ? { [REVIEW_BASE_BRANCH_HEADER]: REVIEW_BASE_BRANCH_VERSION }
          : {}),
        ...(input.cloudWakeups ? { [CLOUD_WAKEUP_HEADER]: CLOUD_WAKEUP_CAPABILITY } : {}),
        ...(input.cloudWakeupState
          ? { [CLOUD_WAKEUP_STATE_HEADER]: CLOUD_WAKEUP_STATE_CAPABILITY }
          : {}),
        ...(input.runtimeHarness === undefined
          ? {}
          : { [RUNTIME_HARNESS_HEADER]: input.runtimeHarness }),
        ...(input.kiloCliVersion === undefined
          ? {}
          : { [KILO_CLI_VERSION_HEADER]: input.kiloCliVersion }),
        ...(input.wrapperVersion === undefined
          ? {}
          : { [WRAPPER_VERSION_HEADER]: input.wrapperVersion }),
      },
    });
    if (response.status !== 101 || !response.webSocket) {
      throw new Error(`Unexpected sandbox control v2 upgrade: ${response.status}`);
    }
    response.webSocket.accept();
    return new FakeWrapper(response.webSocket);
  }

  send(frame: unknown): void {
    this.socket.send(JSON.stringify(frame));
  }

  /** Whether the socket's close event has been observed. */
  isClosed(): boolean {
    return this.closeCode !== null;
  }

  /** How many frames this wrapper has received, consumed or queued. */
  receivedFrames(): number {
    return this.received;
  }

  /** Raw frames the Worker sent that did not match the protocol schema. */
  unparsedFrames(): readonly string[] {
    return [...this.unparsed];
  }

  /** Observe every parsed inbound frame without consuming the queue. */
  onFrame(listener: (frame: ControlPlaneWrapperFrame) => void): () => void {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  }

  /** Pushes one native event batch for a session, as the real wrapper does. */
  sendSessionEvents(sessionId: string, events: readonly FakeNativeEvent[]): void {
    this.send({ type: 'session.events', sessionId, events });
  }

  sendRaw(data: string): void {
    this.socket.send(data);
  }

  /** The next frame, or null when the socket closes or the wait times out. */
  next(timeoutMs = INTEGRATION_WAIT_TIMEOUT_MS): Promise<ControlPlaneWrapperFrame | null> {
    const queued = this.messages.shift();
    if (queued) return Promise.resolve(queued);
    if (this.closeCode !== null) return Promise.resolve(null);
    return new Promise(resolve => {
      const waiter = (frame: ControlPlaneWrapperFrame | null) => {
        clearTimeout(timer);
        resolve(frame);
      };
      const timer = setTimeout(() => {
        const index = this.frameWaiters.indexOf(waiter);
        if (index >= 0) this.frameWaiters.splice(index, 1);
        resolve(null);
      }, timeoutMs);
      this.frameWaiters.push(waiter);
    });
  }

  /**
   * The next frame whose type is not in `skipped`. Frames the control plane may
   * send in the background, such as the worktree snapshot capture started when a
   * wrapper attaches, can land before the frame a test is waiting for.
   */
  async nextSkipping(
    skipped: readonly ControlPlaneWrapperFrame['type'][],
    timeoutMs = INTEGRATION_WAIT_TIMEOUT_MS
  ): Promise<ControlPlaneWrapperFrame | null> {
    const deadline = Date.now() + timeoutMs;
    for (;;) {
      const frame = await this.next(Math.max(0, deadline - Date.now()));
      if (frame === null || !skipped.includes(frame.type)) return frame;
    }
  }

  async hello(input: FakeWrapperHelloInput): Promise<ControlPlaneWrapperFrame | null> {
    this.send({
      type: 'hello',
      wrapperId: input.wrapperId,
      allocationId: input.allocationId,
      protocolVersion: input.protocolVersion ?? CONTROL_PLANE_PROTOCOL_VERSION,
      ...(input.redactsNamedSecrets ? { redactsNamedSecrets: true } : {}),
      ...(input.installsSkillsSh ? { installsSkillsSh: true } : {}),
      ...(input.workspaceSnapshots ? { workspaceSnapshots: true } : {}),
      ...(input.snapshotRestoreConfirmed ? { snapshotRestoreConfirmed: true } : {}),
      ...(input.sessionSnapshots ? { sessionSnapshots: true } : {}),
      ...(input.startCommands ? { startCommands: true } : {}),
      ...(input.worktreeGit ? { worktreeGit: true } : {}),
      ...(input.previewTunnel ? { previewTunnel: true } : {}),
      ...(input.supportsGitSigning ? { supportsGitSigning: true } : {}),
      ...(input.sandboxV1 ? { sandboxV1: true } : {}),
      ...(input.sandboxTerminals ? { sandboxTerminals: true } : {}),
      ...(input.assistantOutcomeSubtype ? { assistantOutcomeSubtype: true } : {}),
      ...(input.gitFailureEvidence ? { gitFailureEvidence: true } : {}),
      ...(input.autoGit ? { autoGit: true } : {}),
      ...(input.processes === undefined ? {} : { processes: input.processes }),
    });
    return this.next();
  }

  heartbeat(
    active: boolean,
    degraded = false,
    processes?: Array<{ processId: string; status: 'running' | 'exited' }>
  ): void {
    this.send({
      type: 'heartbeat',
      active,
      degraded,
      ...(processes === undefined ? {} : { processes }),
    });
  }

  waitForClose(timeoutMs = 2_000): Promise<number> {
    if (this.closeCode !== null) return Promise.resolve(this.closeCode);
    return new Promise(resolve => {
      const timer = setTimeout(() => resolve(-1), timeoutMs);
      this.closeWaiters.push(code => {
        clearTimeout(timer);
        resolve(code);
      });
    });
  }

  close(): void {
    try {
      this.socket.close();
    } catch {
      // Already closed.
    }
  }
}
