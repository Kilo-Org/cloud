import { createHash } from 'node:crypto';
import { z } from 'zod';
import { fetchKiloServer } from '../kilo-server-auth.js';
import type { KiloEventFeed, KiloEventFeedOptions } from './kilo-event-feed.js';
import {
  createKilo2Api,
  KILO2_REQUEST_TIMEOUT_MS,
  kilo2EventSchema,
  kilo2FormSchema,
  kilo2PermissionSchema,
  kilo2MessageSchema,
  kilo2SessionPath,
} from './kilo2-api.js';
import {
  createKilo2Reads,
  kilo2LocationQuery,
  projectKilo2Permission,
  projectKilo2Question,
} from './kilo2-reads.js';
import type { HarnessActivity } from './harness-activity.js';
import { kilo2MessageActivity, kilo2MessageRole, kilo2PartId } from './kilo2-message-activity.js';
import type { Kilo2Message, Kilo2Session } from '../../../src/shared/kilo2-conversation.js';
import { nativeErrorSchema, nativeTurnError } from './kilo2-native-error.js';
import { logToFile } from '../utils.js';

export { nativeTurnError } from './kilo2-native-error.js';

const MAX_FRAME_CHARS = 4 * 1024 * 1024;
const MAX_TRACKED_MESSAGES = 1024;
const MAX_CACHED_SESSIONS = 256;
const SESSION_CACHE_TTL_MS = 30_000;
const drainMarkerSchema = z.object({ sessionID: z.string(), token: z.string().min(1).max(128) });
const textDeltaSchema = z.object({
  assistantMessageID: z.string(),
  ordinal: z.number().int().nonnegative(),
  delta: z.string().optional(),
  text: z.string().optional(),
});
const retryStatusSchema = z.object({
  attempt: z.number(),
  at: z.number(),
  error: z.object({ message: z.string() }),
});
const syntheticEventIdSchema = z.string().startsWith('evt_');

/** V2 uses SSE comments for heartbeats. Preserve them as wrapper liveness evidence. */
export async function* readKilo2Sse(
  body: ReadableStream<Uint8Array>,
  signal: AbortSignal
): AsyncGenerator<string> {
  const reader = body.getReader();
  const decoder = new TextDecoder();
  const parts: string[] = [];
  let frameLength = 0;
  let pendingCr = false;
  let pendingNewline = false;
  try {
    while (!signal.aborted) {
      const next = await reader.read();
      if (next.done) return;
      const decoded = decoder.decode(next.value, { stream: true });
      if (decoded.length === 0) continue;

      // Normalize CRLF per chunk, carrying a split `\r` across chunk boundaries.
      let text = decoded;
      let normalized = '';
      if (pendingCr) {
        if (text[0] === '\n') {
          normalized = '\n';
          text = text.slice(1);
        } else {
          normalized = '\r';
        }
        pendingCr = false;
      }
      const rest = text.replaceAll('\r\n', '\n');
      if (rest.endsWith('\r')) {
        pendingCr = true;
        normalized += rest.slice(0, -1);
      } else {
        normalized += rest;
      }

      let start = 0;
      if (pendingNewline && normalized.length > 0) {
        if (normalized[0] === '\n') {
          if (frameLength > MAX_FRAME_CHARS)
            throw new Error('Kilo v2 event exceeded its bounded window');
          yield parts.length === 0 ? '' : parts.join('');
          parts.length = 0;
          frameLength = 0;
          start = 1;
        } else {
          parts.push('\n');
          frameLength += 1;
        }
        pendingNewline = false;
      }

      while (start < normalized.length) {
        const boundary = normalized.indexOf('\n\n', start);
        if (boundary === -1) {
          let segment = normalized.slice(start);
          if (segment.endsWith('\n')) {
            pendingNewline = true;
            segment = segment.slice(0, -1);
          }
          if (segment.length > 0) {
            parts.push(segment);
            frameLength += segment.length;
          }
          break;
        }
        const segment = normalized.slice(start, boundary);
        if (segment.length > 0) {
          parts.push(segment);
          frameLength += segment.length;
        }
        if (frameLength > MAX_FRAME_CHARS)
          throw new Error('Kilo v2 event exceeded its bounded window');
        yield parts.length === 0 ? '' : parts.join('');
        parts.length = 0;
        frameLength = 0;
        start = boundary + 2;
      }
      if (frameLength + (pendingNewline ? 1 : 0) > MAX_FRAME_CHARS)
        throw new Error('Kilo v2 event exceeded its bounded window');
    }
  } finally {
    await reader.cancel().catch(() => undefined);
    reader.releaseLock();
  }
}

export function createKilo2EventFeed(
  options: KiloEventFeedOptions & { readTimeoutMs?: number }
): KiloEventFeed {
  const lifetime = new AbortController();
  const signal = AbortSignal.any([options.signal, lifetime.signal]);
  const readTimeoutMs = options.readTimeoutMs ?? KILO2_REQUEST_TIMEOUT_MS;
  const api = createKilo2Api(options.source.server);
  const { session, messages, findEarlierParent } = createKilo2Reads(api, options.source.directory);
  const log = options.log ?? logToFile;
  // Each projection re-reads recent messages; forward only assistant messages that changed.
  // A digest keeps change detection from retaining every full native message.
  // `parentUnresolved` records a lookup that history cannot satisfy, so later projections skip it.
  type Projection = {
    digest?: string;
    parentID?: string;
    parentUnresolved?: boolean;
    settled?: boolean;
    completedAt?: number;
  };
  const projected = new Map<string, Projection>();
  const emittedPermissions = new Map<string, string>();
  const sessionCache = new Map<string, { info: Kilo2Session; expiresAt: number }>();
  async function readSession(id: string, forceRefresh: boolean, requestSignal: AbortSignal) {
    if (!forceRefresh) {
      const cached = sessionCache.get(id);
      if (cached && cached.expiresAt > Date.now()) {
        sessionCache.delete(id);
        sessionCache.set(id, cached);
        return cached.info;
      }
      if (cached) sessionCache.delete(id);
    } else sessionCache.delete(id);
    const info = await session(id, requestSignal);
    if (!signal.aborted) {
      sessionCache.delete(id);
      sessionCache.set(id, { info, expiresAt: Date.now() + SESSION_CACHE_TTL_MS });
      if (sessionCache.size > MAX_CACHED_SESSIONS) {
        const oldest = sessionCache.keys().next().value;
        if (oldest !== undefined) sessionCache.delete(oldest);
      }
    }
    return info;
  }
  function isSettledMessage(message: Kilo2Message) {
    if (message.type === 'compaction') return message.status === 'completed';
    if (message.type !== 'assistant') return false;
    if (message.time.completed === undefined || message.retry !== undefined) return false;
    return !(message.content ?? []).some(
      item =>
        item.type === 'tool' &&
        (!item.state || item.state.status === 'streaming' || item.state.status === 'running')
    );
  }
  function recordProjection(
    sessionId: string,
    message: Kilo2Message,
    parentID?: string,
    parentUnresolved = false
  ) {
    const key = `${sessionId}/${message.id}`;
    const previous = projected.get(key);
    const settled = isSettledMessage(message);
    const completedAt = message.time.completed;
    if (
      settled &&
      previous?.settled === true &&
      previous.digest !== undefined &&
      previous.parentID === parentID &&
      previous.completedAt === completedAt
    ) {
      if ((previous.parentUnresolved ?? false) !== parentUnresolved)
        trackProjection(key, { ...previous, parentUnresolved });
      return false;
    }
    const digest = createHash('sha256').update(JSON.stringify({ message, parentID })).digest('hex');
    const changed = previous?.digest !== digest;
    if (
      changed ||
      (previous?.parentUnresolved ?? false) !== parentUnresolved ||
      previous?.settled !== settled ||
      previous?.completedAt !== completedAt ||
      previous?.parentID !== parentID
    )
      trackProjection(key, { digest, parentID, parentUnresolved, settled, completedAt });
    return changed;
  }
  function trackProjection(key: string, projection: Projection) {
    projected.delete(key);
    projected.set(key, projection);
    if (projected.size > MAX_TRACKED_MESSAGES) {
      const oldest = projected.keys().next().value;
      if (oldest !== undefined) projected.delete(oldest);
    }
  }
  let opened = false;
  let frames: AsyncGenerator<string> | undefined;

  function createReadScope() {
    const controller = new AbortController();
    const timers = new Set<ReturnType<typeof setTimeout>>();
    return {
      signal: AbortSignal.any([signal, controller.signal]),
      read<T>(start: () => Promise<T>): Promise<T> {
        const timer = setTimeout(() => {
          controller.abort(new Error(`Kilo v2 read timed out after ${readTimeoutMs}ms`));
        }, readTimeoutMs);
        timers.add(timer);
        let promise: Promise<T>;
        try {
          promise = start();
        } catch (error) {
          clearTimeout(timer);
          timers.delete(timer);
          throw error;
        }
        return promise.finally(() => {
          clearTimeout(timer);
          timers.delete(timer);
        });
      },
      close() {
        for (const timer of timers) clearTimeout(timer);
        timers.clear();
        controller.abort();
      },
    };
  }

  function emit(type: string, properties: Record<string, unknown>, directory?: string) {
    if (!signal.aborted)
      options.onEvent({
        type,
        properties,
        directory,
        nativeRuntimeId: options.source.nativeRuntimeId,
      });
  }
  function report(activity: HarnessActivity, directory?: string) {
    if (!signal.aborted)
      options.onHarnessActivity?.({
        activity,
        directory,
        nativeRuntimeId: options.source.nativeRuntimeId,
      });
  }
  async function translate(frame: string) {
    const data = frame
      .split('\n')
      .filter(line => line.startsWith('data:'))
      .map(line => line.slice(5).trimStart())
      .join('\n');
    if (!data) {
      if (frame.startsWith(':')) emit('server.heartbeat', {});
      return;
    }
    const event = kilo2EventSchema.parse(JSON.parse(data));
    if (event.type === 'server.connected') {
      emit(event.type, {});
      return;
    }
    const directory = event.location?.directory;
    if (event.type === 'command.updated') {
      emit(event.type, {}, directory);
      return;
    }
    if (event.type === 'rpc.kilocode.session-drain.drained') {
      const marker = drainMarkerSchema.parse(event.data);
      emit('session.drained', marker, directory);
      return;
    }
    const id = event.data.sessionID;
    if (typeof id === 'string')
      emit('conversation.event', { sessionID: id, source: { version: 'v2' }, event }, directory);
    if (event.type === 'form.created') {
      const form = kilo2FormSchema.parse(event.data.form);
      emit('question.asked', projectKilo2Question(form), directory);
      return;
    }
    if (event.type === 'form.replied' || event.type === 'form.cancelled') {
      emit(
        event.type === 'form.replied' ? 'question.replied' : 'question.rejected',
        { sessionID: id, requestID: event.data.id },
        directory
      );
      return;
    }
    if (event.type === 'permission.asked') {
      // Envelope IDs do not identify permission requests. V2's event schema
      // omits the request ID; the pending list owns that identity.
      const permissionDirectory = directory ?? options.source.directory;
      const reads = createReadScope();
      try {
        const pending = z.array(kilo2PermissionSchema).parse(
          await reads.read(() =>
            api.data(`/api/permission/request?${kilo2LocationQuery(permissionDirectory)}`, {
              signal: reads.signal,
            })
          )
        );
        const pendingIds = new Set(pending.map(request => request.id));
        for (const [requestId, requestDirectory] of emittedPermissions)
          if (requestDirectory === permissionDirectory && !pendingIds.has(requestId))
            emittedPermissions.delete(requestId);
        for (const request of pending) {
          if (
            request.sessionID === id &&
            request.action === event.data.action &&
            !emittedPermissions.has(request.id)
          ) {
            emittedPermissions.set(request.id, permissionDirectory);
            emit('permission.asked', projectKilo2Permission(request), directory);
          }
        }
      } finally {
        reads.close();
      }
      return;
    }
    if (event.type === 'permission.replied') {
      emit(event.type, event.data, directory);
      return;
    }
    if (typeof id !== 'string') return;
    // The next step start clears retry status. Emit before native reads so a failed
    // read cannot preserve it.
    if (event.type === 'session.execution.started')
      emit('session.turn.open', { sessionID: id }, directory);
    if (event.type === 'session.execution.started' || event.type === 'session.step.started')
      emit('session.status', { sessionID: id, status: { type: 'busy' } }, directory);
    const textKind = event.type.startsWith('session.text.')
      ? 'text'
      : event.type.startsWith('session.reasoning.')
        ? 'reasoning'
        : undefined;
    if (textKind) {
      const text = textDeltaSchema.parse(event.data);
      const partId = kilo2PartId(text.assistantMessageID, textKind, text.ordinal);
      if (event.type.endsWith('.delta'))
        report(
          {
            type: 'delta',
            sessionId: id,
            messageId: text.assistantMessageID,
            partId,
            text: text.delta ?? '',
          },
          directory
        );
      else
        report(
          {
            type: 'part',
            part: {
              sessionId: id,
              messageId: text.assistantMessageID,
              id: partId,
              kind: textKind,
              text: text.text ?? '',
            },
          },
          directory
        );
      return;
    }
    if (event.type.endsWith('.delta')) return;
    if (event.type === 'session.deleted') {
      sessionCache.delete(id);
      emit(event.type, { info: { id } }, directory);
      return;
    }
    // Terminal and retry state does not depend on the native reads below; a failed read
    // must not leave the turn open.
    let nativeDirectory = directory;
    const refreshSession =
      event.type === 'session.created' ||
      event.type === 'session.renamed' ||
      event.type === 'session.updated' ||
      event.type === 'session.model.selected' ||
      event.type === 'session.agent.selected' ||
      event.type === 'session.moved' ||
      event.type === 'session.execution.started';
    const readsMessageHistory =
      event.type === 'session.inbox.delivered' ||
      event.type.startsWith('session.step.') ||
      event.type.startsWith('session.tool.') ||
      event.type.startsWith('session.execution.');
    const reads = createReadScope();
    const eventSignal = reads.signal;
    const sessionPromise = reads.read(() => readSession(id, refreshSession, eventSignal));
    sessionPromise.catch(() => undefined);
    const syntheticPromise =
      event.type === 'session.synthetic'
        ? reads.read(async () => {
            const messageID = syntheticEventIdSchema.parse(event.id).replace(/^evt_/, 'msg_');
            const message = kilo2MessageSchema.parse(
              await api.data(`${kilo2SessionPath(id)}/message/${encodeURIComponent(messageID)}`, {
                signal: eventSignal,
              })
            );
            if (message.id !== messageID || message.type !== 'synthetic')
              throw new Error('Native notice identity mismatch');
            return message;
          })
        : undefined;
    syntheticPromise?.catch(() => undefined);
    const messageHistoryPromise = readsMessageHistory
      ? reads.read(() => messages(id, eventSignal))
      : undefined;
    messageHistoryPromise?.catch(() => undefined);
    try {
      const info = await sessionPromise;
      nativeDirectory = info.location.directory;
      emit(
        'conversation.source',
        { sessionID: id, source: { version: 'v2', session: info } },
        nativeDirectory
      );
      if (syntheticPromise) {
        const message = await syntheticPromise;
        if (recordProjection(id, message))
          emit(
            'conversation.message.updated',
            { sessionID: id, source: { version: 'v2', session: info }, message },
            nativeDirectory
          );
      }
      if (event.type === 'session.created' || event.type === 'session.renamed') {
        emit(
          event.type === 'session.created' ? 'session.created' : 'session.updated',
          { info: { ...info, directory: nativeDirectory } },
          nativeDirectory
        );
      }
      // Read the native database. This preserves content ordinals, tool state,
      // and user-message identity without maintaining a second execution state machine.
      if (messageHistoryPromise) {
        // The prompt an assistant message answers is the user message before it.
        const page = await messageHistoryPromise;
        const stepStart = event.type === 'session.step.started';
        let lookback = page.olderCursor;
        let parentID: string | undefined;
        let parentUnresolved = false;
        for (const message of page.messages) {
          const role = kilo2MessageRole(message);
          if (!role) continue;
          const key = `${id}/${message.id}`;
          const cached = projected.get(key);
          if (role === 'user') {
            parentID = message.id;
            parentUnresolved = false;
          } else {
            parentID ??= cached?.parentID;
            parentUnresolved ||= parentID === undefined && cached?.parentUnresolved === true;
          }
          // A database read can overtake this event and include the next queued
          // prompt. Only its own delivery event may acknowledge a user message.
          if (
            role === 'user' &&
            (event.type !== 'session.inbox.delivered' || message.id !== event.data.inboxID)
          )
            continue;
          // A step start reports only its assistant message and omits parts.
          // It must not suppress a later full projection.
          if (stepStart && message.id !== event.data.assistantMessageID) continue;
          if (role === 'assistant' && parentID === undefined && !parentUnresolved && lookback) {
            const cursor = lookback;
            try {
              const found = await reads.read(() =>
                findEarlierParent(
                  id,
                  cursor,
                  AbortSignal.any([eventSignal, AbortSignal.timeout(2000)])
                )
              );
              if ('parentID' in found) parentID = found.parentID;
              else {
                parentUnresolved = true;
                log(
                  `kilo2 feed phase=parent_lookup_unresolved sessionID=${id} messageID=${message.id} reason=${found.reason}`
                );
              }
            } catch (error) {
              if (signal.aborted || eventSignal.aborted) throw error;
              log(
                `kilo2 feed phase=parent_lookup_failed sessionID=${id} messageID=${message.id} error=${error instanceof Error ? error.message : String(error)}`
              );
            }
            lookback = undefined;
          }
          if (role === 'assistant') {
            const unresolved = parentID === undefined && parentUnresolved;
            if (stepStart) {
              if (
                (parentID !== undefined && cached?.parentID !== parentID) ||
                (cached?.parentUnresolved ?? false) !== unresolved ||
                cached?.digest !== undefined ||
                cached?.settled === true
              )
                trackProjection(key, { parentID, parentUnresolved: unresolved });
            } else if (!recordProjection(id, message, parentID, unresolved)) continue;
          }
          const activity = kilo2MessageActivity(id, message);
          if (!activity) continue;
          const { parts, ...summary } = activity;
          report({ type: 'message', message: summary }, nativeDirectory);
          emit(
            'conversation.message.updated',
            {
              sessionID: id,
              source: { version: 'v2', session: info },
              message,
              ...(summary.role === 'assistant' && parentID !== undefined ? { parentID } : {}),
            },
            nativeDirectory
          );
          if (!stepStart) for (const part of parts) report({ type: 'part', part }, nativeDirectory);
        }
      }
    } finally {
      reads.close();
      if (event.type === 'session.retry.scheduled') {
        const retry = retryStatusSchema.parse(event.data);
        emit(
          'session.status',
          {
            sessionID: id,
            status: {
              type: 'retry',
              attempt: retry.attempt,
              next: retry.at,
              message: retry.error.message,
            },
          },
          nativeDirectory
        );
      }
      if (
        [
          'session.execution.succeeded',
          'session.execution.failed',
          'session.execution.interrupted',
        ].includes(event.type)
      ) {
        const reason = event.type.endsWith('.succeeded')
          ? 'completed'
          : event.type.endsWith('.failed')
            ? 'error'
            : 'interrupted';
        const error = nativeErrorSchema.safeParse(event.data.error);
        // The supervisor settles a close after the native status becomes idle.
        emit('session.status', { sessionID: id, status: { type: 'idle' } }, nativeDirectory);
        emit(
          'session.turn.close',
          {
            sessionID: id,
            reason,
            ...(error.success ? { error: nativeTurnError(error.data) } : {}),
          },
          nativeDirectory
        );
        emit('session.idle', { sessionID: id }, nativeDirectory);
      }
    }
  }
  async function consume() {
    try {
      if (frames)
        for await (const frame of frames) {
          try {
            await translate(frame);
          } catch (error) {
            if (signal.aborted) throw error;
            // SSE does not replay, so one bad frame or failed read must not end the feed.
            log(
              `kilo2 feed phase=frame_failed error=${error instanceof Error ? error.message : String(error)}`
            );
          }
        }
    } catch {
      /* The runtime owns bounded reconnect and recovery. */
    }
    if (!signal.aborted) options.onFailure();
  }
  return {
    async open() {
      if (opened) throw new Error('Kilo v2 event feed is already open');
      const response = await fetchKiloServer(options.source.server, '/api/event', {
        signal,
        headers: { Accept: 'text/event-stream' },
      });
      if (!response.ok || !response.body) throw new Error('Kilo v2 event feed is unavailable');
      frames = readKilo2Sse(response.body, signal);
      const first = await frames.next();
      if (first.done) throw new Error('Kilo v2 event feed did not connect');
      await translate(first.value);
      opened = true;
      void consume().catch(() => undefined);
    },
    close() {
      sessionCache.clear();
      lifetime.abort();
    },
  };
}
