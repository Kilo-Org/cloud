import { randomUUID } from 'node:crypto';
import { setTimeout as wait } from 'node:timers/promises';
import { AWS_EGRESS_CONTROL_TIMEOUT_MS } from '@kilocode/worker-utils/aws-egress';
import {
  AWS_STACK_PROXY_FRESHNESS_MS,
  AWS_STACK_PROXY_HEARTBEAT_MS,
  AWS_STACK_PROXY_LINK_PATH_PREFIX,
  AWS_STACK_PROXY_LINK_PATH_SUFFIX,
  AWS_STACK_PROXY_MAX_GIT_SIGN_COMMIT_BYTES,
  AWS_STACK_PROXY_MAX_GRAPHQL_BODY_BYTES,
  AWS_STACK_PROXY_PROTOCOL_VERSION,
  AWS_STACK_PROXY_SCM_CREDENTIAL_HEADERS,
  AWS_STACK_PROXY_SCM_METHOD_OVERRIDE_HEADERS,
  awsStackProxyInstallationIdSchema,
  awsStackProxyMessageSchema,
  awsStackProxyWorkerMessageSchema,
  type AwsStackProxyEgressDiagnostics,
  type AwsStackProxyGrant,
  type AwsStackProxyMessage,
  type AwsStackProxyProof,
  type AwsStackProxyWorkerMessage,
} from '@kilocode/worker-utils/aws-stack-proxy';
import { isAllowedEgressUrl } from '@kilocode/worker-utils/egress-allowlist';
import {
  EgressAuditRequestSchema,
  type EgressAuditRequest,
} from '@kilocode/worker-utils/egress-audit';
import { cleanEgressHeaders } from '@kilocode/worker-utils/egress-http';
import type { AwsNetworkSecretRef } from '@kilocode/worker-utils/network-secrets';
import { parseControlPlaneCredential } from '@kilocode/worker-utils/control-plane-credential';
import { STANDARD_SCM_HOSTS } from '@kilocode/worker-utils/scm-capability-contract';
import { ControlPlaneUnavailable } from './egress-lease.js';
import { createGrantRegistry } from './grants.js';

/** The subset of the WHATWG WebSocket that the link uses. */
export type LinkSocket = {
  readonly readyState: number;
  send(data: string): void;
  close(code?: number, reason?: string): void;
  addEventListener(type: 'open' | 'close' | 'error', listener: () => void): void;
  addEventListener(type: 'message', listener: (event: { data: unknown }) => void): void;
};

const MAX_MESSAGE_BYTES = 4 * 1024 * 1024;
const PROTOCOL_ERROR = 4400;
const SOCKET_OPEN = 1;
/** One sandbox cannot take every shared RPC slot and starve the rest of the stack proxy. */
export const MAX_PENDING_REQUESTS_PER_SANDBOX = 32;
/** Keep the last ten unsent intervals while the Worker link is disconnected. */
export const MAX_PENDING_EGRESS_DIAGNOSTICS = 10;
/** Why a stack proxy link failed; a closed set so failure logs stay low-cardinality. */
type LinkFailureReason =
  | 'session_error'
  | 'proof_error'
  | 'socket_error'
  | 'protocol_error'
  | 'stale_link'
  | 'socket_closed'
  | 'handshake_timeout';
const FAILURE_LOG_COOLDOWN_MS = 60_000;
const FAILURE_DETAIL_MAX_CHARS = 200;
/** A link must stay ready with fresh grants this long before its drop resets reconnect backoff. */
const RECONNECT_BACKOFF_RESET_UPTIME_MS = AWS_STACK_PROXY_FRESHNESS_MS;

/** Collapses an error into one line, strips token-like values, and caps its length. */
function sanitizeFailureDetail(value: unknown): string | undefined {
  let text: string;
  if (typeof value === 'string') text = value;
  else if (typeof value === 'number') text = String(value);
  else if (value instanceof Error)
    text = value.message ? `${value.name}: ${value.message}` : value.name;
  else return undefined;
  text = text
    .replace(/[\r\n\t]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .replace(/Bearer\s+\S+/gi, 'Bearer [redacted]')
    .replace(/[A-Za-z0-9_-]{32,}/g, '[redacted]');
  if (!text) return undefined;
  return text.length > FAILURE_DETAIL_MAX_CHARS
    ? `${text.slice(0, FAILURE_DETAIL_MAX_CHARS - 1)}…`
    : text;
}

/** Reads the useful, non-payload detail from a socket error or close event. */
function socketEventDetail(event: unknown): unknown {
  if (typeof event !== 'object' || event === null) return undefined;
  const record = event as { error?: unknown; message?: unknown; reason?: unknown; code?: unknown };
  if (record.error !== undefined) return record.error;
  if (typeof record.message === 'string' && record.message) return record.message;
  if (typeof record.reason === 'string' && record.reason) return record.reason;
  if (typeof record.code === 'number') return record.code;
  return undefined;
}

/** Reads the close code and reason from a close event without touching payload data. */
function closeEventDetail(event: unknown): string | undefined {
  if (typeof event !== 'object' || event === null) return undefined;
  const record = event as { code?: unknown; reason?: unknown };
  const parts: string[] = [];
  if (typeof record.code === 'number') parts.push(`code=${record.code}`);
  if (typeof record.reason === 'string' && record.reason) parts.push(record.reason);
  return parts.length > 0 ? parts.join(' ') : undefined;
}

type Reply = Extract<
  AwsStackProxyWorkerMessage,
  { type: 'audit_result' | 'scm_result' | 'secret_result' | 'git_sign_result' }
>;
type EgressDiagnosticsMessage = Extract<AwsStackProxyMessage, { type: 'egress_diagnostics' }>;

/** One link's lifecycle; readiness, proof timing and diagnostics all read this one state. */
type StackLinkState =
  | { kind: 'idle' }
  | { kind: 'connecting'; socket: LinkSocket }
  | { kind: 'challenge'; socket: LinkSocket }
  | { kind: 'proving'; socket: LinkSocket; controller: AbortController }
  | { kind: 'snapshot'; socket: LinkSocket; proofSentAt: number }
  | {
      kind: 'ready';
      socket: LinkSocket;
      readyAt: number;
      closeStale: () => void;
      heartbeat: ReturnType<typeof setInterval>;
    };

/** A request the link contract cannot carry. It fails alone; the link and other grants stay up. */
class UnsendableRequest extends Error {}

/** The secret exists but cannot be read now. `retryable` tells the client whether to retry. */
class NetworkSecretUnavailable extends Error {
  constructor(readonly retryable: boolean) {
    super('Network secret unavailable');
    this.name = 'NetworkSecretUnavailable';
  }
}
type Pending = {
  kind: Reply['type'];
  resolve: (reply: Reply) => void;
  reject: (error: Error) => void;
};

/** The Worker origin is a bare HTTPS origin, so a path or credential cannot redirect the link. */
export function workerOrigin(value: string): URL {
  const origin = new URL(value);
  if (
    origin.protocol !== 'https:' ||
    origin.port ||
    origin.username ||
    origin.password ||
    origin.search ||
    origin.hash ||
    origin.pathname !== '/'
  )
    throw new Error('Invalid Kilo origin');
  return origin;
}

/**
 * Sandbox payloads the proxy buffers are GitHub GraphQL bodies for an SCM decision and raw commit
 * objects for a signing request. Four in flight at the 6 MiB policy cap hold about 88 MiB at peak
 * (body, base64 string and JSON frame per request), which the proxy host serves next to normal
 * traffic. A burst above this fails that request fast instead of queueing, so the buffered bytes
 * stay bounded process-wide. A commit object is at most 1 MiB, well below that peak.
 */
export const MAX_BODY_CARRYING_DECISIONS = 4;
/** One sandbox cannot take every shared slot and starve the rest of the stack proxy. */
export const MAX_BODY_CARRYING_DECISIONS_PER_SANDBOX = 2;
/** A stalled body read would hold its decision slot until the request's 120 s deadline. */
const BODY_READ_DEADLINE_MS = 15_000;
/** Bodies start small and grow to the cap, so a short query does not reserve 6 MiB. */
const INITIAL_BODY_BUFFER_BYTES = 64 * 1024;

/** Why a managed body could not be read; logged as a stable code, never with the body. */
type BodyReadFailure = 'read_deadline' | 'read_overflow' | 'read_error';

/**
 * The body the token service's GitHub policy inspects, for the one request kind that needs it.
 * Only a managed GitHub GraphQL POST qualifies; every other SCM request keeps streaming upstream.
 */
type DecisionBody =
  /** The policy reads no body. */
  | { kind: 'none' }
  /** The body is carried with the decision. */
  | { kind: 'body'; contentType: string; bytes: Uint8Array<ArrayBuffer> }
  /** The policy needs the body but the link cannot carry it; the stream is still intact. */
  | { kind: 'omitted' }
  /** Reading consumed the stream, so the request cannot be forwarded. */
  | { kind: 'unreadable'; reason: BodyReadFailure }
  /** Too many bodies are in flight; refusing now keeps memory bounded. */
  | { kind: 'overloaded' };

/**
 * One stable, body-free event per refused managed body, so operators can count these separately
 * from other 502 and 503 responses.
 */
function logBodyRefusal(reason: 'in_flight_limit' | BodyReadFailure): void {
  console.warn(JSON.stringify({ event: 'aws_stack_proxy_graphql_body_refused', reason }));
}

/** Why the proxy refused a signing request, logged as a stable code and never with the body. */
export type GitSignRefusalReason =
  | 'in_flight_limit'
  | 'method_not_allowed'
  | 'grant_missing'
  | 'bearer_missing'
  | 'declared_too_large'
  | 'body_too_large'
  | 'body_unreadable'
  | 'rate_limit';

/** One body-free event per refused signing request, so operators can count these separately. */
export function logGitSignRefusal(reason: GitSignRefusalReason): void {
  console.warn(JSON.stringify({ event: 'aws_stack_proxy_git_sign_refused', reason }));
}

function isGitHubGraphqlPost(request: Request, target: URL): boolean {
  return (
    request.method === 'POST' &&
    target.hostname === 'api.github.com' &&
    target.pathname === '/graphql'
  );
}

/**
 * True when the request presents the sandbox-facing GitHub credential the Worker's AWS admission
 * accepts: a `kcp1` control credential with purpose `github`. Only that alias resolves to the
 * managed capability whose body the token service inspects; the sandbox's own credential must
 * keep its body between the proxy and GitHub.
 */
function presentsGitHubAlias(headers: Headers): boolean {
  const managed = (alias: string | undefined) =>
    alias !== undefined && parseControlPlaneCredential(alias)?.purpose === 'github';
  const carrier = headers.get('authorization')?.trim();
  const api = carrier?.match(/^(?:token|bearer)[ \t]+(\S+)$/i);
  if (managed(api?.[1])) return true;
  const basic = carrier?.match(/^basic[ \t]+(\S+)$/i);
  if (!basic) return false;
  const decoded = Buffer.from(basic[1], 'base64').toString('utf8');
  const separator = decoded.indexOf(':');
  return (
    separator !== -1 &&
    decoded.slice(0, separator) === 'x-access-token' &&
    managed(decoded.slice(separator + 1))
  );
}

type BodyRead =
  | { kind: 'bytes'; bytes: Uint8Array<ArrayBuffer> }
  | { kind: 'failed'; reason: BodyReadFailure };

/** Reads a body into one growable buffer while applying `maxBytes`, a deadline and an abort. */
async function readBodyBounded(
  body: ReadableStream<Uint8Array>,
  maxBytes: number,
  signal: AbortSignal
): Promise<BodyRead> {
  const reader = body.getReader();
  let deadline: ReturnType<typeof setTimeout> | undefined;
  const expired = new Promise<'expired'>(resolve => {
    deadline = setTimeout(() => resolve('expired'), BODY_READ_DEADLINE_MS);
  });
  let onAbort: (() => void) | undefined;
  const aborted = new Promise<'aborted'>(resolve => {
    if (signal.aborted) return resolve('aborted');
    onAbort = () => resolve('aborted');
    signal.addEventListener('abort', onAbort, { once: true });
  });
  let buffer = new Uint8Array(Math.min(INITIAL_BODY_BUFFER_BYTES, maxBytes));
  let total = 0;
  try {
    for (;;) {
      const read = await Promise.race([reader.read(), expired, aborted]);
      if (read === 'expired') return { kind: 'failed', reason: 'read_deadline' };
      if (read === 'aborted') return { kind: 'failed', reason: 'read_error' };
      if (read.done) break;
      const value = read.value;
      if (value.byteLength === 0) continue;
      if (total + value.byteLength > maxBytes) return { kind: 'failed', reason: 'read_overflow' };
      if (total + value.byteLength > buffer.byteLength) {
        const next = new Uint8Array(
          Math.min(maxBytes, Math.max(buffer.byteLength * 2, total + value.byteLength))
        );
        next.set(buffer.subarray(0, total));
        buffer = next;
      }
      buffer.set(value, total);
      total += value.byteLength;
    }
  } catch {
    return { kind: 'failed', reason: 'read_error' };
  } finally {
    clearTimeout(deadline);
    if (onAbort) signal.removeEventListener('abort', onAbort);
    reader.cancel().catch(() => {});
  }
  return {
    kind: 'bytes',
    bytes: total === buffer.byteLength ? buffer : buffer.slice(0, total),
  };
}

/** Drops a stream the link never read; a carried or failed body is already consumed. */
async function discardUnreadBody(request: Request): Promise<void> {
  const body = request.body;
  if (body !== null && !body.locked) await body.cancel().catch(() => {});
}

type TrackedBodyStream = {
  stream: ReadableStream<Uint8Array>;
  isInFlight: (request: Request) => boolean;
  abort: () => void;
};

/**
 * Streams a buffered decision body upstream in bounded chunks and notifies `onDone` only when the
 * upstream consumer finishes reading or cancels the upload, so the body-decision slot stays held
 * even if `input.upstream` resolves early on response headers while the upload is still in flight.
 */
function trackedBodyStream(bytes: Uint8Array<ArrayBuffer>, onDone: () => void): TrackedBodyStream {
  let remaining: Uint8Array<ArrayBuffer> | undefined = bytes;
  let offset = 0;
  let started = false;
  let finished = false;
  let streamController: ReadableStreamDefaultController<Uint8Array> | undefined;
  const finish = () => {
    if (finished) return;
    finished = true;
    remaining = undefined;
    onDone();
  };
  const stream = new ReadableStream<Uint8Array>(
    {
      start(controller) {
        streamController = controller;
      },
      pull(controller) {
        started = true;
        if (!remaining || offset >= remaining.byteLength) {
          controller.close();
          finish();
          return;
        }
        const end = Math.min(offset + INITIAL_BODY_BUFFER_BYTES, remaining.byteLength);
        controller.enqueue(remaining.slice(offset, end));
        offset = end;
      },
      cancel() {
        finish();
      },
    },
    // Pull strictly on consumer demand so unconsumed test requests never mark the stream started
    // and the final chunk stays in flight until the consumer pulls EOF or cancels.
    { highWaterMark: 0 }
  );
  return {
    stream,
    isInFlight: request => (started || request.body?.locked === true) && !finished,
    abort() {
      if (finished) return;
      finish();
      try {
        streamController?.close();
      } catch {
        // Stream may already be closed or errored.
      }
    },
  };
}

/**
 * Reads the JSON body of a managed GitHub GraphQL POST so the Worker can apply the capability's
 * repository-binding policy. A declared body over the cap stays on the stream: the Worker decides
 * without it, and a managed capability fails closed while an unmanaged request forwards intact.
 */
async function decisionBody(
  request: Request,
  target: URL,
  signal: AbortSignal,
  acquireSlot: () => (() => void) | undefined
): Promise<{ body: DecisionBody; release?: () => void }> {
  if (!isGitHubGraphqlPost(request, target)) return { body: { kind: 'none' } };
  if (!presentsGitHubAlias(request.headers)) return { body: { kind: 'none' } };
  const contentType = request.headers.get('content-type');
  if (contentType?.split(';', 1)[0].trim().toLowerCase() !== 'application/json')
    return { body: { kind: 'none' } };
  if (!request.body) return { body: { kind: 'omitted' } };
  const declared = request.headers.get('content-length');
  if (
    declared !== null &&
    (!/^[0-9]+$/.test(declared) || Number(declared) > AWS_STACK_PROXY_MAX_GRAPHQL_BODY_BYTES)
  )
    return { body: { kind: 'omitted' } };
  const release = acquireSlot();
  if (!release) return { body: { kind: 'overloaded' } };
  const read = await readBodyBounded(request.body, AWS_STACK_PROXY_MAX_GRAPHQL_BODY_BYTES, signal);
  if (read.kind === 'failed') {
    release();
    return { body: { kind: 'unreadable', reason: read.reason } };
  }
  return { body: { kind: 'body', contentType, bytes: read.bytes }, release };
}

/**
 * The stack proxy's one connection to the Worker. It proves the proxy instance role, mirrors the
 * Worker's grants into its registry, and is the grants' audit sink and SCM authority.
 * Audit resolves only on a Worker acknowledgement, so audited egress fails closed when the link
 * is down or its bounded queue is full. An SCM request gets its credential headers from the
 * Worker for that one request, then goes upstream from this proxy; tokens are never stored.
 */
export function createStackLink(input: {
  origin: string;
  installationId: string;
  prove(nonce: string, signal: AbortSignal): Promise<AwsStackProxyProof>;
  /** Sends an authorized SCM request to its public destination. */
  upstream(request: Request): Promise<Response>;
  /** Reads one network secret version with the proxy role. The Worker never sends the value. */
  readSecret(ref: AwsNetworkSecretRef, signal: AbortSignal): Promise<string>;
  proxyVersion?: string;
  generation?: string;
  onReady?: () => void;
  onDisconnected?: () => void;
  connect?: (url: string) => LinkSocket;
  now?: () => number;
  maxPendingRequests?: number;
  maxPendingRequestsPerSandbox?: number;
  reconnectDelayMs?: (attempt: number) => number;
  /** Bounds the pre-snapshot WebSocket handshake. Defaults to AWS_EGRESS_CONTROL_TIMEOUT_MS. */
  handshakeTimeoutMs?: number;
  log?: (line: string) => void;
}) {
  const origin = workerOrigin(input.origin);
  const installationId = awsStackProxyInstallationIdSchema.parse(input.installationId);
  const linkUrl = new URL(
    `${AWS_STACK_PROXY_LINK_PATH_PREFIX}${installationId}${AWS_STACK_PROXY_LINK_PATH_SUFFIX}`,
    origin
  );
  linkUrl.protocol = 'wss:';
  const now = input.now ?? Date.now;
  const log = input.log ?? ((line: string) => console.warn(line));
  const failureWindows = new Map<LinkFailureReason, { at: number; suppressed: number }>();
  /** Logs at most one failure per reason per cooldown window, tallying repeats. */
  function logLinkFailure(reason: LinkFailureReason, detail?: unknown) {
    const at = now();
    const previous = failureWindows.get(reason);
    if (previous && at - previous.at < FAILURE_LOG_COOLDOWN_MS) {
      previous.suppressed += 1;
      return;
    }
    const suppressed = previous?.suppressed ?? 0;
    failureWindows.set(reason, { at, suppressed: 0 });
    const cleaned = sanitizeFailureDetail(detail);
    log(
      JSON.stringify({
        event: 'aws_stack_proxy_link_failure',
        reason,
        ...(cleaned ? { detail: cleaned } : {}),
        suppressed,
      })
    );
  }
  const connect = input.connect ?? ((url: string) => new WebSocket(url) as LinkSocket);
  const maxPending = input.maxPendingRequests ?? 256;
  const maxPendingRequestsPerSandbox =
    input.maxPendingRequestsPerSandbox ?? MAX_PENDING_REQUESTS_PER_SANDBOX;
  const handshakeTimeoutMs = input.handshakeTimeoutMs ?? AWS_EGRESS_CONTROL_TIMEOUT_MS;
  const reconnectDelay =
    input.reconnectDelayMs ??
    ((attempt: number) => Math.min(30_000, 500 * 2 ** attempt) * (0.5 + Math.random() / 2));
  const pending = new Map<string, Pending>();
  const pendingBySandbox = new Map<string, number>();
  const pendingEgressDiagnostics: EgressDiagnosticsMessage[] = [];
  let linkState: StackLinkState = { kind: 'idle' };
  const grants = createGrantRegistry({
    audit,
    forwardScm,
    resolveSecret,
    now,
    onExpired: () => {
      if (linkState.kind === 'ready') linkState.closeStale();
    },
  });
  /** The proxy runs one link, so these counters are the process-wide in-flight count. */
  let bodyDecisions = 0;
  const bodyDecisionsBySandbox = new Map<string, number>();

  function acquireBodyDecision(sandboxId: string): (() => void) | undefined {
    if (bodyDecisions >= MAX_BODY_CARRYING_DECISIONS) return undefined;
    const sandboxCount = bodyDecisionsBySandbox.get(sandboxId) ?? 0;
    if (sandboxCount >= MAX_BODY_CARRYING_DECISIONS_PER_SANDBOX) return undefined;
    bodyDecisions += 1;
    bodyDecisionsBySandbox.set(sandboxId, sandboxCount + 1);
    let released = false;
    return () => {
      if (released) return;
      released = true;
      bodyDecisions -= 1;
      const remaining = (bodyDecisionsBySandbox.get(sandboxId) ?? 1) - 1;
      if (remaining <= 0) bodyDecisionsBySandbox.delete(sandboxId);
      else bodyDecisionsBySandbox.set(sandboxId, remaining);
    };
  }

  function queueEgressDiagnostics(message: EgressDiagnosticsMessage) {
    if (pendingEgressDiagnostics.length >= MAX_PENDING_EGRESS_DIAGNOSTICS)
      pendingEgressDiagnostics.shift();
    pendingEgressDiagnostics.push(message);
  }

  function flushPendingEgressDiagnostics(socket: LinkSocket) {
    while (pendingEgressDiagnostics.length > 0) {
      if (socket.readyState !== SOCKET_OPEN) return;
      try {
        send(socket, pendingEgressDiagnostics[0]);
      } catch {
        return;
      }
      pendingEgressDiagnostics.shift();
    }
  }

  async function session(signal: AbortSignal): Promise<boolean> {
    const socket = connect(linkUrl.href);
    const closed = Promise.withResolvers<boolean>();
    linkState =
      socket.readyState === SOCKET_OPEN
        ? { kind: 'challenge', socket }
        : { kind: 'connecting', socket };
    const pendingHeartbeats: number[] = [];
    let terminalFailure = false;
    let finished = false;
    const reportFailure = (reason: LinkFailureReason, detail?: unknown) => {
      if (signal.aborted || terminalFailure) return;
      terminalFailure = true;
      logLinkFailure(reason, detail);
    };
    const fail = (detail?: string) => {
      reportFailure('protocol_error', detail);
      closeAndFinish(PROTOCOL_ERROR, 'protocol error');
    };
    const abort = () => {
      if (!finished) closeAndFinish(1000, 'proxy stopping');
    };
    signal.addEventListener('abort', abort, { once: true });

    function handle(message: AwsStackProxyWorkerMessage) {
      if (message.type === 'challenge') {
        if (linkState.kind !== 'challenge' || linkState.socket !== socket)
          return fail('unexpected_message');
        const controller = new AbortController();
        linkState = { kind: 'proving', socket, controller };
        input
          .prove(message.nonce, controller.signal)
          .then(proof => {
            if (finished || controller.signal.aborted) return;
            if (linkState.kind !== 'proving' || linkState.controller !== controller) return;
            linkState = { kind: 'snapshot', socket, proofSentAt: now() };
            send(socket, {
              type: 'proof',
              protocolVersion: AWS_STACK_PROXY_PROTOCOL_VERSION,
              proof,
              ...(input.proxyVersion ? { proxyVersion: input.proxyVersion } : {}),
              ...(input.generation ? { generation: input.generation } : {}),
            });
          })
          .catch(error => {
            if (finished) return;
            if (!controller.signal.aborted) reportFailure('proof_error', error);
            closeAndFinish(PROTOCOL_ERROR, 'protocol error');
          });
        return;
      }
      if (message.type === 'snapshot') {
        if (linkState.kind !== 'snapshot' || linkState.socket !== socket)
          return fail('unexpected_message');
        const { proofSentAt } = linkState;
        clearTimeout(handshakeTimeout);
        if (!grants.replace(message.grants, message.freshForMs, proofSentAt)) return closeStale();
        const heartbeat = setInterval(() => {
          if (finished) return;
          if (linkState.kind !== 'ready' || linkState.socket !== socket) return;
          // The grant registry is the single source of truth for link freshness.
          if (!grants.fresh()) return closeStale();
          try {
            send(socket, { type: 'heartbeat' });
          } catch (error) {
            reportFailure('socket_error', error);
            closeAndFinish();
            return;
          }
          pendingHeartbeats.push(now());
        }, AWS_STACK_PROXY_HEARTBEAT_MS);
        linkState = { kind: 'ready', socket, readyAt: now(), closeStale, heartbeat };
        failureWindows.clear();
        flushPendingEgressDiagnostics(socket);
        input.onReady?.();
        return;
      }
      if (linkState.kind !== 'ready' || linkState.socket !== socket)
        return fail('unexpected_message');
      switch (message.type) {
        case 'grant':
          if (!grants.fresh()) return closeStale();
          grants.put(message.grant);
          return;
        case 'revoke':
          grants.revoke(message.address, message.allocationId);
          send(socket, {
            type: 'revoked',
            address: message.address,
            allocationId: message.allocationId,
          });
          return;
        case 'renew': {
          const sentAt = pendingHeartbeats.shift();
          if (sentAt === undefined || !grants.renew(message.freshForMs, sentAt))
            return closeStale();
          return;
        }
        case 'audit_result':
        case 'scm_result':
        case 'secret_result':
        case 'git_sign_result': {
          const entry = pending.get(message.id);
          if (entry?.kind === message.type) entry.resolve(message);
          return;
        }
      }
    }

    socket.addEventListener('message', event => {
      if (finished) return;
      try {
        if (typeof event.data !== 'string') return fail('invalid_message');
        if (event.data.length > MAX_MESSAGE_BYTES) return fail('message_too_large');
        let raw: unknown;
        try {
          raw = JSON.parse(event.data);
        } catch {
          return fail('parse_error');
        }
        const parsed = awsStackProxyWorkerMessageSchema.safeParse(raw);
        if (!parsed.success) return fail('invalid_message');
        handle(parsed.data);
      } catch {
        fail('message_handler_error');
      }
    });
    const finish = (event?: unknown) => {
      if (finished) return;
      finished = true;
      const current = linkState;
      const reachedReady = current.kind === 'ready' && current.socket === socket;
      const healthy =
        reachedReady &&
        current.kind === 'ready' &&
        now() - current.readyAt >= RECONNECT_BACKOFF_RESET_UPTIME_MS &&
        grants.fresh();
      clearTimeout(handshakeTimeout);
      if (current.kind !== 'idle' && current.socket === socket) {
        if (current.kind === 'ready') clearInterval(current.heartbeat);
        if (current.kind === 'proving') current.controller.abort();
        linkState = { kind: 'idle' };
      }
      signal.removeEventListener('abort', abort);
      if (!signal.aborted && !terminalFailure) {
        terminalFailure = true;
        logLinkFailure('socket_closed', closeEventDetail(event));
      }
      if (reachedReady) input.onDisconnected?.();
      for (const entry of pending.values()) entry.reject(new ControlPlaneUnavailable());
      closed.resolve(healthy);
    };
    /** Closes the socket best-effort, then always tears down the session even on a half-open link. */
    function closeAndFinish(code?: number, reason?: string) {
      try {
        if (code === undefined) socket.close();
        else socket.close(code, reason);
      } catch {
        // A half-open socket may refuse close; finish still releases the session below.
      }
      finish();
    }
    const closeStale = () => {
      if (finished) return;
      if (linkState.kind === 'idle' || linkState.socket !== socket) return;
      if (linkState.kind === 'connecting' || linkState.kind === 'challenge') return;
      reportFailure('stale_link');
      closeAndFinish(4408, 'stale link');
    };
    const onSocketError = (event?: unknown) => {
      if (finished) return;
      reportFailure('socket_error', socketEventDetail(event));
      closeAndFinish();
    };
    socket.addEventListener('open', () => {
      if (finished) return;
      if (linkState.kind !== 'connecting' || linkState.socket !== socket) return;
      linkState = { kind: 'challenge', socket };
    });
    socket.addEventListener('close', finish);
    socket.addEventListener('error', onSocketError);
    const handshakeTimeout = setTimeout(() => {
      if (finished) return;
      const current = linkState;
      if (current.kind === 'idle' || current.socket !== socket || current.kind === 'ready') return;
      reportFailure('handshake_timeout', current.kind);
      if (current.kind === 'proving') current.controller.abort();
      closeAndFinish(4408, 'handshake timeout');
    }, handshakeTimeoutMs);
    return closed.promise;
  }

  return {
    /** Keeps one link open until the signal aborts. Grants outlive a short reconnect. */
    async run(signal: AbortSignal) {
      let attempt = 0;
      while (!signal.aborted) {
        // Only an abort ends the loop: without a link every grant expires and the stack has no egress.
        const healthy = await session(signal).catch(error => {
          if (!signal.aborted) logLinkFailure('session_error', error);
          return false;
        });
        attempt = healthy ? 0 : attempt + 1;
        await wait(reconnectDelay(attempt), undefined, { signal }).catch(() => {});
      }
    },
    grants,
    gitSign,
    /** Sends one bounded diagnostics interval, retaining it until a link is ready. */
    publishEgressDiagnostics(diagnostics: AwsStackProxyEgressDiagnostics): boolean {
      const message: EgressDiagnosticsMessage = { type: 'egress_diagnostics', diagnostics };
      if (!awsStackProxyMessageSchema.safeParse(message).success) return false;
      const socket = linkState.kind === 'ready' ? linkState.socket : undefined;
      if (socket && socket.readyState === SOCKET_OPEN && pendingEgressDiagnostics.length === 0) {
        try {
          send(socket, message);
          return true;
        } catch {
          queueEgressDiagnostics(message);
          return false;
        }
      }
      queueEgressDiagnostics(message);
      if (socket && socket.readyState === SOCKET_OPEN) flushPendingEgressDiagnostics(socket);
      return pendingEgressDiagnostics.length === 0;
    },
  };

  /** One request and its reply on the current link, bounded in count and time. */
  async function ask<T extends Reply['type']>(
    kind: T,
    sandboxId: string,
    message: (id: string) => AwsStackProxyMessage,
    signal: AbortSignal
  ): Promise<Extract<Reply, { type: T }>> {
    if (signal.aborted) throw new ControlPlaneUnavailable();
    const socket = linkState.kind === 'ready' ? linkState.socket : undefined;
    if (!socket || socket.readyState !== SOCKET_OPEN || pending.size >= maxPending)
      throw new ControlPlaneUnavailable();
    const sandboxPending = pendingBySandbox.get(sandboxId) ?? 0;
    if (sandboxPending >= maxPendingRequestsPerSandbox) throw new ControlPlaneUnavailable();
    const id = randomUUID();
    // The Worker closes the link on a malformed message, which would drop every grant on the stack.
    const outgoing = awsStackProxyMessageSchema.safeParse(message(id));
    if (!outgoing.success) throw new UnsendableRequest();
    const reply = Promise.withResolvers<Reply>();
    pending.set(id, { kind, ...reply });
    pendingBySandbox.set(sandboxId, sandboxPending + 1);
    const abort = () => reply.reject(new ControlPlaneUnavailable());
    const timeout = setTimeout(abort, AWS_EGRESS_CONTROL_TIMEOUT_MS);
    signal.addEventListener('abort', abort, { once: true });
    try {
      try {
        send(socket, outgoing.data);
      } catch {
        throw new ControlPlaneUnavailable();
      }
      return (await reply.promise) as Extract<Reply, { type: T }>;
    } finally {
      clearTimeout(timeout);
      signal.removeEventListener('abort', abort);
      pending.delete(id);
      const remaining = (pendingBySandbox.get(sandboxId) ?? 1) - 1;
      if (remaining <= 0) pendingBySandbox.delete(sandboxId);
      else pendingBySandbox.set(sandboxId, remaining);
    }
  }

  async function audit(grant: AwsStackProxyGrant, row: EgressAuditRequest, signal: AbortSignal) {
    const request = EgressAuditRequestSchema.parse(row);
    const reply = await ask(
      'audit_result',
      grant.sandboxId,
      id => ({
        type: 'audit',
        id,
        sandboxId: grant.sandboxId,
        allocationId: grant.allocationId,
        request,
      }),
      signal
    );
    if (!reply.accepted) throw new ControlPlaneUnavailable();
  }

  async function forwardScm(grant: AwsStackProxyGrant, request: Request, signal: AbortSignal) {
    const target = new URL(request.url);
    if (
      target.protocol !== 'https:' ||
      target.port ||
      target.username ||
      target.password ||
      target.hash ||
      !isAllowedEgressUrl(target, STANDARD_SCM_HOSTS)
    )
      throw new ControlPlaneUnavailable();
    const credentials = AWS_STACK_PROXY_SCM_CREDENTIAL_HEADERS.flatMap(name => {
      const value = request.headers.get(name);
      return value === null ? [] : [[name, value] as [typeof name, string]];
    });
    const decision = await decisionBody(request, target, signal, () =>
      acquireBodyDecision(grant.sandboxId)
    );
    const { body, release } = decision;
    if (body.kind === 'overloaded') {
      logBodyRefusal('in_flight_limit');
      return new Response(null, { status: 503 });
    }
    if (body.kind === 'unreadable') {
      logBodyRefusal(body.reason);
      await discardUnreadBody(request);
      return new Response(null, { status: 502 });
    }
    let upstreamSettled = false;
    let bodyDone = false;
    let abortCleanup: (() => void) | undefined;
    let tracked: TrackedBodyStream | undefined;
    let upstreamRequest: Request | undefined;
    const releaseIfReady = () => {
      if (!upstreamSettled || !bodyDone) return;
      abortCleanup?.();
      abortCleanup = undefined;
      release?.();
    };
    try {
      const reply = await ask(
        'scm_result',
        grant.sandboxId,
        id => ({
          type: 'scm',
          id,
          sandboxId: grant.sandboxId,
          allocationId: grant.allocationId,
          method: request.method,
          url: target.href,
          headers: credentials,
          ...(body.kind === 'body'
            ? {
                body: {
                  contentType: body.contentType,
                  base64: Buffer.from(
                    body.bytes.buffer,
                    body.bytes.byteOffset,
                    body.bytes.byteLength
                  ).toString('base64'),
                },
              }
            : {}),
        }),
        signal
      ).catch((error: unknown) => {
        if (error instanceof UnsendableRequest) return undefined;
        throw error;
      });
      const result = reply?.result ?? { kind: 'deny', status: 400 };
      if (result.kind === 'deny') {
        await discardUnreadBody(request);
        return new Response(null, { status: result.status });
      }
      const headers = cleanEgressHeaders(request.headers);
      for (const name of AWS_STACK_PROXY_SCM_CREDENTIAL_HEADERS) headers.delete(name);
      for (const [name, value] of result.headers) {
        if (value === '') headers.delete(name);
        else headers.set(name, value);
      }
      for (const name of AWS_STACK_PROXY_SCM_METHOD_OVERRIDE_HEADERS) headers.delete(name);
      let forwardBody: ReadableStream<Uint8Array> | null = request.body;
      if (body.kind === 'body') {
        headers.set('content-length', String(body.bytes.byteLength));
        tracked = trackedBodyStream(body.bytes, () => {
          bodyDone = true;
          releaseIfReady();
        });
        forwardBody = tracked.stream;
      }
      const options: RequestInit & { duplex: 'half' } = {
        method: request.method,
        headers,
        body: forwardBody,
        duplex: 'half',
        redirect: 'manual',
        signal,
      };
      upstreamRequest = new Request(target, options);
      const response = await input.upstream(upstreamRequest);
      if (response.status >= 400) tracked?.abort();
      return response;
    } catch (error) {
      tracked?.abort();
      throw error;
    } finally {
      upstreamSettled = true;
      if (!tracked || !upstreamRequest || !tracked.isInFlight(upstreamRequest)) {
        bodyDone = true;
        releaseIfReady();
      } else {
        const onAbort = () => {
          bodyDone = true;
          releaseIfReady();
        };
        if (signal.aborted) {
          onAbort();
        } else {
          signal.addEventListener('abort', onAbort, { once: true });
          abortCleanup = () => signal.removeEventListener('abort', onAbort);
        }
      }
    }
  }

  /**
   * Signs one raw commit object for a sandbox through the Worker. The link carries the commit
   * bytes and the sandbox runtime handle; the Worker answers with SSHSIG armor. Only an admitted
   * request reaches the signer, so a refusal here is final for that commit.
   */
  async function gitSign(
    grant: AwsStackProxyGrant,
    handle: string,
    commitBytes: Uint8Array<ArrayBuffer>,
    signal: AbortSignal
  ): Promise<Response> {
    if (
      commitBytes.byteLength === 0 ||
      commitBytes.byteLength > AWS_STACK_PROXY_MAX_GIT_SIGN_COMMIT_BYTES
    )
      return new Response(null, { status: 400 });
    const release = acquireBodyDecision(grant.sandboxId);
    if (!release) {
      logGitSignRefusal('in_flight_limit');
      return new Response(null, { status: 503 });
    }
    try {
      const reply = await ask(
        'git_sign_result',
        grant.sandboxId,
        id => ({
          type: 'git_sign',
          id,
          sandboxId: grant.sandboxId,
          allocationId: grant.allocationId,
          handle,
          commit: {
            base64: Buffer.from(
              commitBytes.buffer,
              commitBytes.byteOffset,
              commitBytes.byteLength
            ).toString('base64'),
          },
        }),
        signal
      ).catch((error: unknown) => {
        if (error instanceof UnsendableRequest) return undefined;
        throw error;
      });
      const result = reply?.result ?? { kind: 'deny' as const, status: 400 as const };
      if (result.kind === 'deny') return new Response(null, { status: result.status });
      return new Response(result.signature, {
        status: 200,
        headers: { 'content-type': 'text/plain; charset=utf-8' },
      });
    } finally {
      release();
    }
  }

  /**
   * Asks the grant's owner what one placeholder means for this request. The answer names an SSM
   * parameter version in this stack; the proxy reads the value itself and keeps it only in memory.
   */
  async function resolveSecret(
    grant: AwsStackProxyGrant,
    alias: string,
    request: Request,
    signal: AbortSignal
  ): Promise<unknown> {
    const reply = await ask(
      'secret_result',
      grant.sandboxId,
      id => ({
        type: 'secret',
        id,
        sandboxId: grant.sandboxId,
        allocationId: grant.allocationId,
        credential: alias,
        method: request.method,
        url: request.url,
      }),
      signal
    ).catch((error: unknown) => {
      if (error instanceof UnsendableRequest) return undefined;
      if (error instanceof ControlPlaneUnavailable) throw new NetworkSecretUnavailable(true);
      throw error;
    });
    const result = reply?.result ?? { kind: 'unknown' as const };
    switch (result.kind) {
      case 'unknown':
        return null;
      case 'unavailable':
        throw new NetworkSecretUnavailable(result.retryable);
      case 'denied':
        return { type: 'network-denied', key: result.key, reason: result.reason };
      case 'resolved': {
        const { aws, ...policy } = result.secret;
        if (aws.installation !== installationId) throw new NetworkSecretUnavailable(false);
        const value = await input.readSecret(aws, signal).catch((error: unknown) => {
          throw new NetworkSecretUnavailable(Reflect.get(Object(error), 'retryable') === true);
        });
        return { type: 'network', ...policy, value };
      }
    }
  }
}

function send(socket: LinkSocket, message: AwsStackProxyMessage) {
  socket.send(JSON.stringify(message));
}
