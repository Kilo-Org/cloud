import type { drizzle } from 'drizzle-orm/durable-sqlite';
import { isRecord } from '../../shared/kilo-event.js';
import {
  CONTROL_PLANE_WORKTREE_GIT_TIMEOUT_MS,
  controlPlaneKiloRequestInputSchema,
  controlPlaneTerminalInputSchema,
  controlPlaneWorktreeCaptureInputSchema,
  controlPlaneWrapperFrameSchema,
  type ControlPlaneControlResult,
  type ControlPlaneKiloRequestInput,
  type ControlPlaneRequestError,
  type ControlPlaneTerminalInput,
  type ControlPlaneWorktreeCaptureInput,
  type ControlPlaneWrapperFrame,
} from '../../shared/control-plane-protocol.js';
import {
  PreviewServicesScanSchema,
  type ListPreviewServicesOutput,
} from '../../shared/preview-services.js';
import {
  controlPlaneWorktreeGitInputSchema,
  type ControlPlaneWorktreeGitInput,
} from '../../shared/worktree-git-operations.js';
import type { AllocationState } from './allocation.js';
import type { Platform } from './platform.js';
import {
  WRAPPER_DISCONNECTED,
  WRAPPER_NOT_CONNECTED,
  WRAPPER_REQUEST_TIMED_OUT,
  WRAPPER_WRITE_FAILED,
} from '@kilocode/app-shared/cloud-agent-error';
import { utf8ByteLengthExceeds } from '@kilocode/app-shared/cloud-agent';
import { MAX_WORKTREE_SNAPSHOT_BYTES } from '../../shared/worktree-changes-wire.js';
import { readWorkspaceSpec, readWorkspaceSpecState } from './workspace-spec.js';
import type { WrapperLink } from './wrapper-link.js';

/** Upper bound on concurrently outstanding wrapper control requests. */
const MAX_PENDING_CONTROL_REQUESTS = 64;

/** Wrapper scan bound plus headroom, below the generic control request budget. */
const PREVIEW_SERVICES_CONTROL_TIMEOUT_MS = 6_000;

/** Upper bound on waiting for the serial queue before a native live read is dispatched. */
const NATIVE_READ_QUEUE_TIMEOUT_MS = 5_000;

const NATIVE_READ_QUEUE_TIMED_OUT = 'Timed out waiting for the sandbox control queue';

const PRE_SEND_NOT_READY_MESSAGES = new Set([WRAPPER_NOT_CONNECTED, WRAPPER_WRITE_FAILED]);

/** Largest valid wrapper frame plus envelope headroom, in UTF-8 bytes. */
export const MAX_WRAPPER_FRAME_BYTES = MAX_WORKTREE_SNAPSHOT_BYTES + 64 * 1024;

export type WrapperFrameValidation = { ok: true; frame: ControlPlaneWrapperFrame } | { ok: false };

/**
 * One decoded WebSocket frame. Validation is cached on the decoded object so the same frame is
 * never parsed or validated again when it flows through the data, reply and lifecycle handlers.
 */
export type DecodedWrapperMessage =
  | { ok: false }
  | { ok: true; value: unknown; validation?: WrapperFrameValidation };

let wrapperTextDecoder: TextDecoder | null = null;

/** Decodes and parses one incoming wrapper frame once, reusing a module-level decoder. */
export function decodeWrapperMessage(message: string | ArrayBuffer): DecodedWrapperMessage {
  if (typeof message === 'string') {
    if (
      message.length > MAX_WRAPPER_FRAME_BYTES ||
      utf8ByteLengthExceeds(message, MAX_WRAPPER_FRAME_BYTES)
    ) {
      return { ok: false };
    }
  } else if (message.byteLength > MAX_WRAPPER_FRAME_BYTES) {
    return { ok: false };
  }
  try {
    const text =
      typeof message === 'string'
        ? message
        : (wrapperTextDecoder ??= new TextDecoder()).decode(message);
    return { ok: true, value: JSON.parse(text) };
  } catch {
    return { ok: false };
  }
}

/** Accepts either an already-decoded frame or a raw message for backward compatibility. */
export function toDecodedWrapperMessage(
  message: DecodedWrapperMessage | string | ArrayBuffer
): DecodedWrapperMessage {
  return typeof message === 'string' || message instanceof ArrayBuffer
    ? decodeWrapperMessage(message)
    : message;
}

/** Validates a decoded frame against the control-plane schema at most once. */
export function validateWrapperFrame(decoded: DecodedWrapperMessage): WrapperFrameValidation {
  if (!decoded.ok) return { ok: false };
  if (decoded.validation !== undefined) return decoded.validation;
  const result = controlPlaneWrapperFrameSchema.safeParse(decoded.value);
  const validation: WrapperFrameValidation = result.success
    ? { ok: true, frame: result.data }
    : { ok: false };
  decoded.validation = validation;
  return validation;
}

function controlRequestFailure(
  code: string,
  message: string,
  retryable: boolean
): ControlPlaneControlResult {
  return { ok: false, error: { code, message, retryable } };
}

/**
 * Requests sent to the wrapper that wait for its reply, and the uploads whose write window is
 * open. Each belongs to the socket it went out on: a request settles when that socket answers,
 * closes or is replaced, and an upload ends with its socket or with a newer connection. Replies
 * are settled on the socket message path, not the serial queue, so a queued request can await its
 * own reply. `timeoutMs` is read at each request: tests shorten it on a live instance.
 */
export function createPendingRequests(timeoutMs: () => number) {
  const requests = new Map<
    string,
    {
      socket: WebSocket;
      resolve: (result: ControlPlaneControlResult) => void;
      timer: ReturnType<typeof setTimeout>;
      onWrapperReply?: () => void;
      disconnectFailure?: ControlPlaneControlResult;
    }
  >();
  const uploads = new Map<string, WebSocket>();
  const settle = (requestId: string, result: ControlPlaneControlResult): void => {
    const pending = requests.get(requestId);
    if (pending === undefined) return;
    clearTimeout(pending.timer);
    requests.delete(requestId);
    pending.resolve(result);
  };
  return {
    /** How long a request waits for the wrapper's reply unless it names its own bound. */
    timeoutMs,
    /** Control requests still waiting for a wrapper reply. */
    requests: () => requests.size,
    /** File uploads whose write window is open. */
    uploads: () => uploads.size,
    /** The reply to a request sent on `socket`, or `timeoutFailure` after `timeoutMs`. */
    register(
      requestId: string,
      socket: WebSocket,
      timeoutMs: number,
      timeoutFailure = controlRequestFailure('not_ready', WRAPPER_REQUEST_TIMED_OUT, true),
      onWrapperReply?: () => void,
      disconnectFailure?: ControlPlaneControlResult
    ): Promise<ControlPlaneControlResult> {
      return new Promise<ControlPlaneControlResult>(resolve => {
        const timer = setTimeout(() => {
          requests.delete(requestId);
          resolve(timeoutFailure);
        }, timeoutMs);
        requests.set(requestId, { socket, resolve, timer, onWrapperReply, disconnectFailure });
      });
    },
    settle,
    /**
     * Fails every request sent on `socket` as disconnected at once, so a dropped wrapper does not
     * leave callers waiting the full request timeout.
     */
    disconnect(socket: WebSocket): void {
      const defaultResult = controlRequestFailure('not_ready', WRAPPER_DISCONNECTED, true);
      for (const [requestId, pending] of requests) {
        if (pending.socket === socket) {
          settle(requestId, pending.disconnectFailure ?? defaultResult);
        }
      }
    },
    /** Settles a request with the wrapper's reply, if it came on the request's own socket. */
    reply(socket: WebSocket, requestId: string, result: ControlPlaneControlResult): void {
      const pending = requests.get(requestId);
      if (pending?.socket !== socket) return;
      pending.onWrapperReply?.();
      settle(requestId, result);
    },
    uploadSocket: (requestId: string) => uploads.get(requestId),
    trackUpload(requestId: string, socket: WebSocket): void {
      uploads.set(requestId, socket);
    },
    dropUpload(requestId: string): void {
      uploads.delete(requestId);
    },
    /** Ends the uploads of a closed socket. */
    dropUploadsOn(socket: WebSocket): void {
      for (const [requestId, upload] of uploads) if (upload === socket) uploads.delete(requestId);
    },
    /**
     * Ends the uploads on every socket but a newly accepted one, also one of an older allocation
     * that stays open: no chunk of them may go out after that hello.
     */
    keepUploadsOn(socket: WebSocket): void {
      for (const [requestId, upload] of uploads) if (upload !== socket) uploads.delete(requestId);
    },
  };
}

/**
 * The wrapper result frames that answer a correlated control request. Kept as
 * one list so a new request kind cannot be registered without its reply being
 * resolvable (spec §10).
 */
const CORRELATED_RESULT_FRAME_TYPES = new Set<string>([
  'worktree.result',
  'terminal.result',
  'kilo.result',
  'preview.result',
  'sandbox.result',
]);

type CorrelatedResultFrame = Extract<
  ControlPlaneWrapperFrame,
  {
    type:
      | 'worktree.result'
      | 'terminal.result'
      | 'kilo.result'
      | 'preview.result'
      | 'sandbox.result';
  }
>;

function isCorrelatedResultFrame(frame: unknown): frame is CorrelatedResultFrame {
  if (!isRecord(frame)) return false;
  return typeof frame.type === 'string' && CORRELATED_RESULT_FRAME_TYPES.has(frame.type);
}

/** Maps one terminal request to its wrapper frame, preserving the operation. */
function terminalRequestFrame(
  requestId: string,
  input: ControlPlaneTerminalInput
): Extract<
  ControlPlaneWrapperFrame,
  { type: 'terminal.create' | 'terminal.resize' | 'terminal.close' | 'terminal.connect' }
> {
  switch (input.operation) {
    case 'create':
      return {
        type: 'terminal.create',
        requestId,
        session: input.session,
        payload: input.payload,
      };
    case 'resize':
      return {
        type: 'terminal.resize',
        requestId,
        session: input.session,
        payload: input.payload,
      };
    case 'close':
      return {
        type: 'terminal.close',
        requestId,
        session: input.session,
        payload: input.payload,
      };
    case 'connect':
      return {
        type: 'terminal.connect',
        requestId,
        session: input.session,
        payload: input.payload,
      };
  }
}

export type PendingRequests = ReturnType<typeof createPendingRequests>;

/**
 * Result of the queued half of a control request: either an early failure, or
 * the wrapper-reply promise the caller awaits outside the queue.
 */
type ControlRequestHandoff =
  | { promise: Promise<ControlPlaneControlResult> }
  | { error: ControlPlaneControlResult };

type ControlDatabase = ReturnType<typeof drizzle>;

/** The owners a control request asks. Each answer is read when it is used. */
export type ControlOwners = {
  allocation: { read(): Promise<AllocationState> };
  wrapper: Pick<WrapperLink, 'bound' | 'send' | 'attachment'>;
  pending: PendingRequests;
  stop: { inFlight(): boolean };
  /** Fences the workspace disk snapshot: the disk is about to change. */
  snapshots: { fence(reason?: string, sessionId?: string): void };
};

/**
 * Binds one request frame to the connected socket and registers it in the pending map; call it on
 * the serial queue. The wrapper's reply is resolved on the raw socket path, so callers await the
 * returned promise OUTSIDE the queue (spec §10: RPCs return at once). `timeoutMs` overrides the
 * default request bound for operations with a longer bound (worktree deletion), and
 * `validateDispatch` names a refusal once the bound socket is known.
 */
export async function beginControlRequest(
  db: ControlDatabase,
  owners: ControlOwners,
  frame: Extract<ControlPlaneWrapperFrame, { requestId: string }>,
  timeoutMs: number = owners.pending.timeoutMs(),
  timeoutFailure?: ControlPlaneControlResult,
  validateDispatch?: (state: AllocationState, socket: WebSocket) => string | undefined,
  onWrapperReply?: () => void,
  disconnectFailure?: ControlPlaneControlResult
): Promise<ControlRequestHandoff> {
  const state = await owners.allocation.read();
  const socket = owners.wrapper.bound(state);
  if (socket === null) {
    return { error: controlRequestFailure('not_ready', WRAPPER_NOT_CONNECTED, true) };
  }
  const refusal = validateDispatch?.(state, socket);
  if (refusal !== undefined)
    return {
      error: controlRequestFailure(refusal, 'The workspace request is no longer current', true),
    };
  if (frame.type === 'worktree.git' && owners.wrapper.attachment(socket)?.worktreeGit !== true) {
    return {
      error: controlRequestFailure(
        'wrapper_upgrade_required',
        'This sandbox must restart with an updated runtime before using Sync or Restack.',
        false
      ),
    };
  }
  if (owners.pending.requests() >= MAX_PENDING_CONTROL_REQUESTS) {
    return {
      error: controlRequestFailure('busy', 'Too many outstanding control requests', true),
    };
  }
  if (frame.type === 'worktree.git' || frame.type.startsWith('terminal.')) {
    const workspace = readWorkspaceSpecState(db);
    if (workspace?.contract === 'sandbox_v1') {
      if (workspace.desiredState === 'deleted' || owners.stop.inFlight())
        return {
          error: controlRequestFailure('not_ready', 'The workspace is not available', true),
        };
      // `requestTerminal` already fences the snapshot with its reason and sessionId.
      if (frame.type === 'worktree.git') owners.snapshots.fence('workspace_mutation');
    }
  }
  const promise = owners.pending.register(
    frame.requestId,
    socket,
    timeoutMs,
    timeoutFailure,
    onWrapperReply,
    disconnectFailure
  );
  if (!owners.wrapper.send(socket, frame)) {
    owners.pending.settle(
      frame.requestId,
      controlRequestFailure('not_ready', WRAPPER_WRITE_FAILED, true)
    );
    return { error: controlRequestFailure('not_ready', WRAPPER_WRITE_FAILED, true) };
  }
  return { promise };
}

/**
 * Settles a pending control request from a wrapper result frame. Runs on the raw socket message
 * path (before the serial queue) so a queued request that awaits its own result cannot deadlock
 * the queue.
 */
export function resolveControlReply(
  pending: PendingRequests,
  ws: WebSocket,
  message: DecodedWrapperMessage | string | ArrayBuffer
): void {
  const decoded = toDecodedWrapperMessage(message);
  if (!decoded.ok || !isCorrelatedResultFrame(decoded.value)) {
    return;
  }
  const validation = validateWrapperFrame(decoded);
  if (!validation.ok || !isCorrelatedResultFrame(validation.frame)) {
    return;
  }
  const frame = validation.frame;
  pending.reply(
    ws,
    frame.requestId,
    frame.ok ? { ok: true, result: frame.result } : { ok: false, error: frame.error }
  );
}

/**
 * Forwards one worktree-change request to the wrapper and returns its result. Only the bound
 * socket, the pending entry and the write happen under the serial queue. The wrapper's reply is
 * awaited OUTSIDE it, so a capture cannot stall `session.events`/`outcome`/`deliver`/the alarm for
 * 30 s (spec §10: RPCs return at once).
 */
export async function requestWorktreeCapture(
  platform: Platform,
  db: ControlDatabase,
  owners: ControlOwners,
  input: ControlPlaneWorktreeCaptureInput
): Promise<ControlPlaneControlResult> {
  const parsed = controlPlaneWorktreeCaptureInputSchema.parse(input);
  if (
    parsed.operation === 'snapshot' &&
    readWorkspaceSpec(db)?.spec.repositoryPolicy === 'isolated-read-only'
  ) {
    return controlRequestFailure(
      'unsupported',
      'Fresh repository workspaces do not capture snapshots',
      false
    );
  }
  const handoff = await platform.enqueue(async () => {
    const requestId = crypto.randomUUID();
    const frame: ControlPlaneWrapperFrame =
      parsed.operation === 'snapshot'
        ? { type: 'worktree.snapshot', requestId, session: parsed.session, payload: parsed.payload }
        : { type: 'worktree.summary', requestId, session: parsed.session, payload: parsed.payload };
    return beginControlRequest(db, owners, frame);
  });
  return 'error' in handoff ? handoff.error : handoff.promise;
}

/**
 * Forwards one Sync/Restack request to the wrapper and returns its shared
 * `worktreeBranchOperationResult`. The reply budget is the longer git-operation bound (fetch +
 * rebase + push), not the 30s capture bound: these operations force-push with a lease, so a
 * premature timeout would report failure for work that then completes.
 */
export async function requestWorktreeGit(
  platform: Platform,
  db: ControlDatabase,
  owners: ControlOwners,
  input: ControlPlaneWorktreeGitInput
): Promise<ControlPlaneControlResult> {
  const parsed = controlPlaneWorktreeGitInputSchema.parse(input);
  const handoff = await platform.enqueue(async () => {
    const requestId = crypto.randomUUID();
    const frame: ControlPlaneWrapperFrame = {
      type: 'worktree.git',
      requestId,
      session: parsed.session,
      payload: parsed.payload,
    };
    // A lost reply after a lease push leaves the outcome unknown, so neither a timeout nor a
    // disconnect of the in-flight request may invite a retry.
    return beginControlRequest(
      db,
      owners,
      frame,
      CONTROL_PLANE_WORKTREE_GIT_TIMEOUT_MS,
      controlRequestFailure(
        'operation_outcome_unknown',
        'The sandbox did not answer the branch operation in time; it may have completed',
        false
      ),
      undefined,
      undefined,
      controlRequestFailure(
        'operation_outcome_unknown',
        'The sandbox disconnected while the branch operation was in flight; it may have completed',
        false
      )
    );
  });
  return 'error' in handoff ? handoff.error : handoff.promise;
}

/**
 * Forwards exactly one terminal create/resize/close/connect request to the wrapper and returns its
 * result. Like worktree captures, only the bind/pending/write happen under the serial queue; the
 * reply is awaited outside it.
 */
export async function requestTerminal(
  platform: Platform,
  db: ControlDatabase,
  owners: ControlOwners,
  input: ControlPlaneTerminalInput
): Promise<ControlPlaneControlResult> {
  const parsed = controlPlaneTerminalInputSchema.parse(input);
  const handoff = await platform.enqueue(async () => {
    owners.snapshots.fence('terminal', parsed.session.sessionId);
    return beginControlRequest(db, owners, terminalRequestFrame(crypto.randomUUID(), parsed));
  });
  return 'error' in handoff ? handoff.error : handoff.promise;
}

/**
 * Forwards one allowlisted native Kilo read to the live wrapper. It never starts or wakes an
 * allocation: only a bound wrapper socket answers, so a stopped session returns `not_ready`
 * without any provider call. The socket binding is the allocation and connection fence, so a
 * superseded wrapper cannot answer for its successor.
 */
export async function requestKilo(
  platform: Platform,
  db: ControlDatabase,
  owners: ControlOwners,
  input: ControlPlaneKiloRequestInput
): Promise<ControlPlaneControlResult> {
  const parsed = controlPlaneKiloRequestInputSchema.parse(input);
  const timeoutMs = Math.min(owners.pending.timeoutMs(), NATIVE_READ_QUEUE_TIMEOUT_MS);
  let expired = false;
  return new Promise<ControlPlaneControlResult>((resolve, reject) => {
    let settled = false;
    const queueTimeout = controlRequestFailure('not_ready', NATIVE_READ_QUEUE_TIMED_OUT, true);
    const deadline = setTimeout(() => {
      if (settled) return;
      settled = true;
      expired = true;
      resolve(queueTimeout);
    }, timeoutMs);
    try {
      void platform
        .enqueue(async () => {
          if (expired) return undefined;
          const frame: ControlPlaneWrapperFrame = {
            type: 'kilo.request',
            requestId: crypto.randomUUID(),
            session: parsed.session,
            operation: parsed.operation,
          };
          return beginControlRequest(db, owners, frame);
        })
        .then(
          queued => {
            clearTimeout(deadline);
            if (settled) return;
            settled = true;
            if (queued === undefined) {
              resolve(queueTimeout);
              return;
            }
            resolve('error' in queued ? queued.error : queued.promise);
          },
          error => {
            clearTimeout(deadline);
            if (settled) return;
            settled = true;
            reject(error);
          }
        );
    } catch (error) {
      clearTimeout(deadline);
      settled = true;
      reject(error);
    }
  });
}

/**
 * Asks the bound wrapper to scan for preview services. Its reply is awaited outside the queue like
 * every other control request; a request that never reached the wrapper reads as `not_ready`.
 */
export async function scanPreviewServices(
  platform: Platform,
  db: ControlDatabase,
  owners: ControlOwners
): Promise<ListPreviewServicesOutput> {
  const handoff = await platform.enqueue(async () =>
    beginControlRequest(
      db,
      owners,
      {
        type: 'preview.list',
        requestId: crypto.randomUUID(),
      },
      Math.min(owners.pending.timeoutMs(), PREVIEW_SERVICES_CONTROL_TIMEOUT_MS)
    )
  );
  if ('error' in handoff) {
    if (handoff.error.ok) throw new Error('Unexpected preview service scan result');
    if (PRE_SEND_NOT_READY_MESSAGES.has(handoff.error.error.message)) {
      return { services: [], status: 'not_ready' };
    }
    previewServicesFailure(handoff.error.error);
  }
  const result = await handoff.promise;
  if (!result.ok) previewServicesFailure(result.error);
  const parsed = PreviewServicesScanSchema.safeParse(result.result);
  if (!parsed.success) throw new Error('Invalid preview service scan result');
  return { services: parsed.data.services, status: 'running' };
}

function previewServicesFailure(error: ControlPlaneRequestError): never {
  if (error.message === WRAPPER_REQUEST_TIMED_OUT) {
    throw new Error('Preview service discovery timed out');
  }
  throw new Error(`Preview service scan failed (${error.code})`);
}
