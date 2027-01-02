import { withTimeout } from '@kilocode/worker-utils';
import type { CloudStatusType } from '../shared/protocol.js';
import {
  SandboxStatusSnapshotSchema,
  type SandboxStatusSnapshot,
} from '../shared/sandbox-status.js';
import { getSandboxSessionStub } from '../sandbox-session/session-stub.js';
import type { Env } from '../types.js';
import { logger } from '../logger.js';
import { sessionIngest } from '../session-ingest-auth.js';
import type { HostedTenant } from '../hosted-tenant.js';
import { openSessionStreamSocket, type SessionStreamOpenResult } from './session-stream-socket.js';
import { projectPublicCloudAgentExtensionEvent } from './cloud-agent-extension-events.js';
import {
  projectPublicStructuredPaths,
  publicCloudAgentDirectory,
} from './public-sdk-projection.js';

/**
 * The Cloud Agent system feed for a hosted session (spec §10). It carries the
 * infrastructure lifecycle a local Kilo client cannot otherwise observe:
 * preparation steps, the Cloud lifecycle status, and the sandbox status
 * snapshot.
 *
 * The data is the session DO's authoritative `/stream` feed, bridged into a
 * bounded SSE response. One upstream connection replays the stored preparation
 * and cloud-status events with the materialized preparation and sandbox
 * snapshots, then tails live pushes. The bridge only reads — it never prepares
 * a route or wakes the sandbox — and every payload passes an allowlist before
 * it reaches a client.
 */

/** Public Kilo facade path for the system feed (the `/kilo` prefix is stripped). */
export const SYSTEM_FEED_KILO_PATH = '/cloud-agent/event';

/** The event types the single upstream stream replays and tails. */
const SYSTEM_FEED_EVENT_TYPES = 'preparing,cloud.status,cloud.sandbox.status';

const HEARTBEAT_INTERVAL_MS = 10_000;
const MAX_SYSTEM_FEED_QUEUE_SIZE = 64;
const MAX_SYSTEM_FEED_EVENT_BYTES = 256 * 1024;
const MAX_PENDING_REPLAY_FRAMES = 1_024;
const MAX_PENDING_REPLAY_BYTES = MAX_SYSTEM_FEED_QUEUE_SIZE * MAX_SYSTEM_FEED_EVENT_BYTES;
const SLOW_SUBSCRIBER_ERROR = 'System event subscriber fell behind';
const IDENTITY_TTL_MS = 1_000;
const IDENTITY_RESOLVE_DEADLINE_MS = 2_000;
const IDENTITY_RESOLVE_MAX_ATTEMPTS = 3;

const encoder = new TextEncoder();

type JsonRecord = Record<string, unknown>;
type FeedOpenResult = SessionStreamOpenResult | { kind: 'rejected' };
export type SystemFeedRootSessionResolver = (params: {
  env: Env;
  userId: string;
  kiloSessionId: string;
  tenant?: HostedTenant;
}) => Promise<{ cloudAgentSessionId: string } | null>;
type FeedStartupFailure = {
  upstream: Exclude<FeedOpenResult['kind'], 'open'> | 'ended' | 'replay_buffer_full';
};

function isRecord(value: unknown): value is JsonRecord {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/** One event the system feed publishes, addressed by the public session id. */
export type PublicSystemFeedEvent =
  | {
      type: 'preparing';
      properties: { sessionID: string; directory: string; preparation: JsonRecord };
    }
  | {
      type: 'cloud.status';
      properties: {
        sessionID: string;
        directory: string;
        cloudStatus: { type: CloudStatusType; step?: string; message?: string };
      };
    }
  | {
      type: 'cloud.sandbox.status';
      properties: { sessionID: string; directory: string; sandbox: SandboxStatusSnapshot };
    };

/**
 * Projects one stored stream event into the public system feed, or null when it
 * is not part of the allowlist. Preparation payloads are path-projected; the
 * sandbox snapshot is schema-validated; the Cloud status reuses the existing
 * public extension-event projection.
 */
export function projectSystemFeedEvent(
  streamEventType: string,
  data: unknown,
  kiloSessionId: string
): PublicSystemFeedEvent | null {
  const directory = publicCloudAgentDirectory(kiloSessionId);
  switch (streamEventType) {
    case 'preparing': {
      if (!isRecord(data)) return null;
      const preparation = projectPublicStructuredPaths({ ...data }, kiloSessionId);
      if (typeof preparation.step !== 'string') return null;
      return {
        type: 'preparing',
        properties: { sessionID: kiloSessionId, directory, preparation },
      };
    }
    case 'cloud.status':
    case 'connected': {
      // Both carry `cloudStatus`: a `cloud.status` event and the derived status
      // in the connect snapshot.
      const projected = projectPublicCloudAgentExtensionEvent(
        { stream_event_type: 'cloud.status', payload: data },
        kiloSessionId
      );
      if (projected === null || projected.type !== 'cloud.status') return null;
      return {
        type: 'cloud.status',
        properties: {
          sessionID: kiloSessionId,
          directory,
          cloudStatus: projected.properties.cloudStatus,
        },
      };
    }
    case 'cloud.sandbox.status': {
      const parsed = SandboxStatusSnapshotSchema.safeParse(data);
      if (!parsed.success) return null;
      return {
        type: 'cloud.sandbox.status',
        properties: { sessionID: kiloSessionId, directory, sandbox: parsed.data },
      };
    }
    default:
      return null;
  }
}

function defaultSystemFeedRootSessionResolver(params: {
  env: Env;
  ctx?: Pick<ExecutionContext, 'waitUntil'>;
}): SystemFeedRootSessionResolver {
  return async ({ env, userId, kiloSessionId, tenant }) => {
    if (!params.env.SESSION_INGEST) return null;
    const lookup = { kiloUserId: userId, kiloSessionId };
    const ingest = sessionIngest(env, params.ctx);
    return tenant !== undefined
      ? ingest.resolveTenantCloudAgentRootSession(tenant.organizationId, lookup)
      : ingest.resolveCloudAgentRootSessionForKiloSession(lookup);
  };
}

async function verifySystemFeedIdentity(
  resolveRoot: SystemFeedRootSessionResolver,
  params: {
    env: Env;
    userId: string;
    kiloSessionId: string;
    cloudAgentSessionId: string;
    tenant?: HostedTenant;
  }
): Promise<'verified' | 'denied' | 'unavailable'> {
  const deadlineAt = Date.now() + IDENTITY_RESOLVE_DEADLINE_MS;
  for (let attempt = 0; attempt < IDENTITY_RESOLVE_MAX_ATTEMPTS; attempt += 1) {
    const remaining = deadlineAt - Date.now();
    if (remaining <= 0) return 'unavailable';
    const pending = (async () =>
      resolveRoot({
        env: params.env,
        userId: params.userId,
        kiloSessionId: params.kiloSessionId,
        tenant: params.tenant,
      }))();
    // A timed-out resolve may settle later; absorb it so it never rejects unhandled.
    pending.catch(() => undefined);
    try {
      const root = await withTimeout(pending, remaining, 'System feed identity resolve timed out');
      if (root?.cloudAgentSessionId !== params.cloudAgentSessionId) return 'denied';
      return 'verified';
    } catch {
      // A transient resolver failure or timeout is retried within the deadline.
    }
  }
  return 'unavailable';
}

function systemFeedIdentityDenied(): Response {
  return Response.json(
    {
      error: 'KILO_SESSION_NOT_FOUND',
      message: 'Cloud Agent root Kilo session was not found',
    },
    { status: 404 }
  );
}

function systemFeedStartupFailure(failure: FeedStartupFailure): Response {
  const liveRuntimeUnavailable = failure.upstream === 'stopped';
  const outcome = liveRuntimeUnavailable
    ? 'KILO_LIVE_RUNTIME_UNAVAILABLE'
    : 'KILO_SESSION_READ_RETRYABLE';
  logger
    .withFields({ event: 'system_feed_start', outcome, ...failure })
    .warn('System feed startup failed');
  return Response.json(
    {
      error: outcome,
      message: liveRuntimeUnavailable
        ? 'Cloud Agent live runtime is not available for the system feed; retry the request'
        : 'Cloud Agent system feed is temporarily unavailable; retry the request',
    },
    { status: 503, headers: { 'Retry-After': '1' } }
  );
}

/**
 * Opens the bounded SSE system feed for one owned hosted session. Backpressure
 * ends the subscriber and closes the upstream; cancel does the same. The
 * upstream ending closes the stream so a client reconnects to fresh snapshots.
 */
export async function openSystemFeedStream(params: {
  env: Env;
  ctx?: Pick<ExecutionContext, 'waitUntil'>;
  userId: string;
  cloudAgentSessionId: string;
  kiloSessionId: string;
  tenant?: HostedTenant;
  resolveRootSession?: SystemFeedRootSessionResolver;
  /** Called once when an opened feed ends for any reason; never for a failed start. */
  onClose?: () => void;
}): Promise<Response> {
  const resolveRoot =
    params.resolveRootSession ??
    defaultSystemFeedRootSessionResolver({ env: params.env, ctx: params.ctx });
  const initialIdentity = await verifySystemFeedIdentity(resolveRoot, params);
  if (initialIdentity === 'denied') return systemFeedIdentityDenied();
  if (initialIdentity === 'unavailable') {
    return systemFeedStartupFailure({ upstream: 'unavailable' });
  }
  const initialIdentityVerifiedAt = Date.now();

  const pendingFrames: Uint8Array[] = [];
  let bufferedFrames = 0;
  let pendingBytes = 0;
  let closed = false;
  const bufferFrame = (frame: Uint8Array): boolean => {
    if (
      bufferedFrames === MAX_PENDING_REPLAY_FRAMES ||
      pendingBytes + frame.byteLength > MAX_PENDING_REPLAY_BYTES
    )
      return false;
    pendingFrames.push(frame);
    bufferedFrames += 1;
    pendingBytes += frame.byteLength;
    return true;
  };
  const startup: { failure?: FeedStartupFailure } = {};
  let reportOverflow = (): void => {
    startup.failure ??= { upstream: 'replay_buffer_full' };
  };
  let onEnd = (): void => {
    startup.failure ??= { upstream: 'ended' };
  };
  let enqueue = (frame: Uint8Array): void => {
    if (startup.failure !== undefined) return;
    if (!bufferFrame(frame)) reportOverflow();
  };

  let result: FeedOpenResult;
  try {
    result = await openSessionStreamSocket({
      stub: getSandboxSessionStub(params.env, params.userId, params.cloudAgentSessionId),
      search: `?eventTypes=${SYSTEM_FEED_EVENT_TYPES}&kiloSessionId=${encodeURIComponent(params.kiloSessionId)}`,
      operationName: 'systemFeedEvents',
      onMessage(payload) {
        if (closed || !isRecord(payload) || typeof payload.streamEventType !== 'string') return;
        const event = projectSystemFeedEvent(
          payload.streamEventType,
          payload.data,
          params.kiloSessionId
        );
        if (event === null) return;
        const encoded = encoder.encode(`data: ${JSON.stringify(event)}\n\n`);
        if (encoded.byteLength > MAX_SYSTEM_FEED_EVENT_BYTES) return;
        enqueue(encoded);
      },
      onEnd: () => onEnd(),
    });
  } catch {
    result = { kind: 'rejected' };
  }
  if (result.kind !== 'open') {
    return systemFeedStartupFailure({ upstream: result.kind });
  }
  if (startup.failure !== undefined) {
    result.socket.close();
    return systemFeedStartupFailure(startup.failure);
  }

  let heartbeat: ReturnType<typeof setInterval> | null = null;
  let streamDone = false;
  let cancelled = false;
  let activeController: ReadableStreamDefaultController<Uint8Array> | null = null;
  let identityVerifiedAt: number | null = initialIdentityVerifiedAt;
  let revalidation: Promise<boolean> | null = null;
  const closeUpstream = (): void => {
    if (closed) return;
    closed = true;
    if (heartbeat !== null) {
      clearInterval(heartbeat);
      heartbeat = null;
    }
    result.socket.close();
    params.onClose?.();
  };
  const dropPending = (): void => {
    pendingFrames.length = 0;
    bufferedFrames = 0;
    pendingBytes = 0;
  };
  const identityFresh = (): boolean =>
    identityVerifiedAt !== null && Date.now() - identityVerifiedAt < IDENTITY_TTL_MS;
  const revalidateIdentity = (): Promise<boolean> => {
    if (identityFresh()) return Promise.resolve(true);
    if (revalidation !== null) return revalidation;
    const run = (async () => {
      const outcome = await verifySystemFeedIdentity(resolveRoot, params);
      if (outcome !== 'verified') return false;
      identityVerifiedAt = Date.now();
      return true;
    })();
    const tracked: Promise<boolean> = run.finally(() => {
      if (revalidation === tracked) revalidation = null;
    });
    revalidation = tracked;
    return tracked;
  };
  const abortStreamForIdentity = (): void => {
    closeUpstream();
    dropPending();
    const controller = activeController;
    if (controller === null || cancelled || streamDone) return;
    streamDone = true;
    controller.close();
  };
  const flushPending = (controller: ReadableStreamDefaultController<Uint8Array>): void => {
    if (cancelled || streamDone) return;
    if (pendingFrames.length === 0) {
      if (closed) {
        streamDone = true;
        controller.close();
      }
      return;
    }
    if (!identityFresh()) {
      void revalidateIdentity().then(verified => {
        if (cancelled || streamDone) return;
        if (!verified) {
          abortStreamForIdentity();
          return;
        }
        flushPending(controller);
      });
      return;
    }
    while ((controller.desiredSize ?? 0) > 0) {
      const frame = pendingFrames.shift();
      if (frame === undefined) break;
      bufferedFrames -= 1;
      pendingBytes -= frame.byteLength;
      controller.enqueue(frame);
    }
    if (closed && pendingFrames.length === 0) {
      streamDone = true;
      controller.close();
    }
  };

  const stream = new ReadableStream<Uint8Array>(
    {
      start(controller) {
        activeController = controller;
        const failSlowSubscriber = (): void => {
          if (closed || cancelled || streamDone) return;
          closeUpstream();
          dropPending();
          streamDone = true;
          controller.error(new Error(SLOW_SUBSCRIBER_ERROR));
        };
        const send = (frame: Uint8Array): void => {
          if (closed || cancelled || streamDone) return;
          if (pendingFrames.length !== 0 || !identityFresh()) {
            if (!bufferFrame(frame)) {
              failSlowSubscriber();
              return;
            }
            flushPending(controller);
            return;
          }
          if ((controller.desiredSize ?? 0) > 0) {
            controller.enqueue(frame);
            return;
          }
          // The stream queue is full and nothing is buffered; fail closed rather
          // than grow past the bounded replay buffer.
          failSlowSubscriber();
        };
        onEnd = (): void => {
          if (closed || cancelled || streamDone) return;
          closeUpstream();
          flushPending(controller);
        };
        reportOverflow = (): void => {
          if (closed || cancelled || streamDone) return;
          closeUpstream();
          dropPending();
          streamDone = true;
          controller.error(new Error(SLOW_SUBSCRIBER_ERROR));
        };
        enqueue = send;
        flushPending(controller);
        heartbeat = setInterval(
          () => send(encoder.encode(': heartbeat\n\n')),
          HEARTBEAT_INTERVAL_MS
        );
      },
      pull(controller) {
        flushPending(controller);
      },
      cancel() {
        cancelled = true;
        closeUpstream();
        dropPending();
      },
    },
    { highWaterMark: MAX_SYSTEM_FEED_QUEUE_SIZE, size: () => 1 }
  );

  return new Response(stream, {
    headers: {
      'Content-Type': 'text/event-stream',
      'Cache-Control': 'no-cache, no-transform',
      'X-Accel-Buffering': 'no',
      'X-Content-Type-Options': 'nosniff',
    },
  });
}
