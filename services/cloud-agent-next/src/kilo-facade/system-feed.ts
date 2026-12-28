import type { CloudStatusType } from '../shared/protocol.js';
import {
  SandboxStatusSnapshotSchema,
  type SandboxStatusSnapshot,
} from '../shared/sandbox-status.js';
import { getSandboxSessionStub } from '../sandbox-session/session-stub.js';
import type { Env } from '../types.js';
import { logger } from '../logger.js';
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
 * bounded SSE response. The event channel replays the stored preparation and
 * cloud-status events with the materialized preparation snapshots, then tails
 * live pushes; a second upstream carries the sandbox status snapshot and its
 * live updates. The bridge only reads — it never prepares a route or wakes the
 * sandbox — and every payload passes an allowlist before it reaches a client.
 */

/** Public Kilo facade path for the system feed (the `/kilo` prefix is stripped). */
export const SYSTEM_FEED_KILO_PATH = '/cloud-agent/event';

/** The stored event types the event channel replays and tails. */
const SYSTEM_FEED_EVENT_TYPES = 'preparing,cloud.status';

const HEARTBEAT_INTERVAL_MS = 10_000;
const MAX_SYSTEM_FEED_QUEUE_SIZE = 64;
const MAX_SYSTEM_FEED_EVENT_BYTES = 256 * 1024;
const MAX_PENDING_REPLAY_FRAMES = 1_024;
const MAX_PENDING_REPLAY_BYTES = MAX_SYSTEM_FEED_QUEUE_SIZE * MAX_SYSTEM_FEED_EVENT_BYTES;
const SLOW_SUBSCRIBER_ERROR = 'System event subscriber fell behind';

const encoder = new TextEncoder();

type JsonRecord = Record<string, unknown>;
type FeedChannel = 'events' | 'sandbox';
type FeedOpenResult = SessionStreamOpenResult | { kind: 'rejected' };
type FeedStartupFailure = {
  channel: FeedChannel;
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

function systemFeedStartupFailure(failure: FeedStartupFailure): Response {
  const liveRuntimeUnavailable = failure.channel === 'events' && failure.upstream === 'stopped';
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

function closeOpenedSocket(result: FeedOpenResult): void {
  if (result.kind === 'open') result.socket.close();
}

/**
 * Opens the bounded SSE system feed for one owned hosted session. Backpressure
 * ends the subscriber and closes both upstreams; cancel does the same. The
 * channel ending closes the stream so a client reconnects to fresh snapshots.
 */
export async function openSystemFeedStream(params: {
  env: Env;
  ctx?: Pick<ExecutionContext, 'waitUntil'>;
  userId: string;
  cloudAgentSessionId: string;
  kiloSessionId: string;
  /** Called once when an opened feed ends for any reason; never for a failed start. */
  onClose?: () => void;
}): Promise<Response> {
  const pendingFrames: Uint8Array[] = [];
  // The sandbox snapshot can arrive before the event channel's replay; hold it
  // until the event bootstrap marker so preparation and cloud status lead.
  const heldSandboxFrames: Uint8Array[] = [];
  let bufferedFrames = 0;
  let pendingBytes = 0;
  let eventsReplayComplete = false;
  let closed = false;
  let activeController: ReadableStreamDefaultController<Uint8Array> | null = null;
  const bufferFrame = (frames: Uint8Array[], frame: Uint8Array): boolean => {
    if (
      bufferedFrames === MAX_PENDING_REPLAY_FRAMES ||
      pendingBytes + frame.byteLength > MAX_PENDING_REPLAY_BYTES
    )
      return false;
    frames.push(frame);
    bufferedFrames += 1;
    pendingBytes += frame.byteLength;
    return true;
  };
  const startup: { failure?: FeedStartupFailure } = {};
  let reportOverflow = (channel: FeedChannel): void => {
    startup.failure ??= { channel, upstream: 'replay_buffer_full' };
  };
  let onEnd = (channel: FeedChannel): void => {
    startup.failure ??= { channel, upstream: 'ended' };
  };
  let enqueue = (frame: Uint8Array, channel: FeedChannel): void => {
    if (startup.failure !== undefined) return;
    if (!bufferFrame(pendingFrames, frame)) reportOverflow(channel);
  };
  const releaseSandboxFrames = (): void => {
    if (eventsReplayComplete) return;
    eventsReplayComplete = true;
    if (closed || startup.failure !== undefined) {
      heldSandboxFrames.length = 0;
      return;
    }
    // Held frames were already admitted and counted against the replay bounds,
    // so queue them for the next pull instead of failing a full stream queue.
    for (const frame of heldSandboxFrames.splice(0)) pendingFrames.push(frame);
    if (activeController !== null) drainReplay(activeController);
  };

  async function openChannel(
    channel: FeedChannel,
    search: string,
    operationName: string
  ): Promise<FeedOpenResult> {
    try {
      return await openSessionStreamSocket({
        stub: getSandboxSessionStub(params.env, params.userId, params.cloudAgentSessionId),
        search,
        operationName,
        onMessage(payload) {
          if (closed || !isRecord(payload) || typeof payload.streamEventType !== 'string') return;
          // The event stream requested `bootstrap=true`; this marker follows its
          // replay and materialized preparation snapshots.
          if (channel === 'events' && payload.streamEventType === 'bootstrap.complete') {
            releaseSandboxFrames();
            return;
          }
          const event = projectSystemFeedEvent(
            payload.streamEventType,
            payload.data,
            params.kiloSessionId
          );
          if (event === null) return;
          const encoded = encoder.encode(`data: ${JSON.stringify(event)}\n\n`);
          if (encoded.byteLength > MAX_SYSTEM_FEED_EVENT_BYTES) return;
          if (channel === 'sandbox' && !eventsReplayComplete) {
            if (startup.failure !== undefined) return;
            if (!bufferFrame(heldSandboxFrames, encoded)) reportOverflow(channel);
            return;
          }
          enqueue(encoded, channel);
        },
        onEnd: () => onEnd(channel),
      });
    } catch {
      return { kind: 'rejected' };
    }
  }

  const eventsOpening = openChannel(
    'events',
    `?eventTypes=${SYSTEM_FEED_EVENT_TYPES}&bootstrap=true`,
    'systemFeedEvents'
  );
  const sandboxOpening = openChannel('sandbox', '?sandboxStatus=true', 'systemFeedSandboxStatus');
  const events = await eventsOpening;
  if (events.kind === 'stopped') {
    const cleanup = sandboxOpening.then(closeOpenedSocket);
    params.ctx?.waitUntil(cleanup);
    return systemFeedStartupFailure({ channel: 'events', upstream: 'stopped' });
  }

  const sandbox = await sandboxOpening;
  const closeSockets = (): void => {
    closeOpenedSocket(events);
    closeOpenedSocket(sandbox);
  };
  const failedOpen: FeedStartupFailure | undefined =
    events.kind !== 'open'
      ? { channel: 'events', upstream: events.kind }
      : sandbox.kind !== 'open'
        ? { channel: 'sandbox', upstream: sandbox.kind }
        : startup.failure;
  if (failedOpen !== undefined) {
    closeSockets();
    return systemFeedStartupFailure(failedOpen);
  }

  let heartbeat: ReturnType<typeof setInterval> | null = null;
  const closeUpstream = (): void => {
    if (closed) return;
    closed = true;
    if (heartbeat !== null) clearInterval(heartbeat);
    // Held frames can no longer be released once the stream is closed.
    heldSandboxFrames.length = 0;
    closeSockets();
    params.onClose?.();
  };
  const drainReplay = (controller: ReadableStreamDefaultController<Uint8Array>): void => {
    while ((controller.desiredSize ?? 0) > 0) {
      const frame = pendingFrames.shift();
      if (frame === undefined) break;
      bufferedFrames -= 1;
      pendingBytes -= frame.byteLength;
      controller.enqueue(frame);
    }
    if (closed && pendingFrames.length === 0) controller.close();
  };

  const stream = new ReadableStream<Uint8Array>(
    {
      start(controller) {
        activeController = controller;
        onEnd = (): void => {
          if (closed) return;
          closeUpstream();
          if (pendingFrames.length === 0) controller.close();
        };
        reportOverflow = (): void => {
          if (closed) return;
          closeUpstream();
          controller.error(new Error(SLOW_SUBSCRIBER_ERROR));
        };
        const failSlowSubscriber = (): void => {
          closeUpstream();
          controller.error(new Error(SLOW_SUBSCRIBER_ERROR));
        };
        const send = (frame: Uint8Array): void => {
          if (closed) return;
          if (pendingFrames.length !== 0) {
            if (bufferFrame(pendingFrames, frame)) return;
            failSlowSubscriber();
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
        enqueue = send;
        drainReplay(controller);
        heartbeat = setInterval(
          () => send(encoder.encode(': heartbeat\n\n')),
          HEARTBEAT_INTERVAL_MS
        );
      },
      pull(controller) {
        drainReplay(controller);
      },
      cancel() {
        closeUpstream();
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
