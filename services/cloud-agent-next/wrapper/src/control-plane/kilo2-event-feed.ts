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
const MESSAGE_COALESCE_MS = 15;
const MESSAGE_CACHE_TTL_MS = 1_000;
const MAX_HISTORY_SESSIONS = 256;
const MAX_PENDING_HISTORY_REQUESTS = 256;
type MessagePage = {
  messages: Kilo2Message[];
  olderCursor?: string | null;
};
type HistoryTicketKind = 'deferred' | 'immediate';
type HistoryRender = (page: MessagePage, info: Kilo2Session) => void | Promise<void>;
type HistoryTicket = {
  kind: HistoryTicketKind;
  generation: number;
  cancelled: boolean;
  committed: boolean;
  rendered: boolean;
  info?: Kilo2Session;
  render?: HistoryRender;
  ready: Promise<void>;
  resolveReady: () => void;
  done: Promise<void>;
  resolveDone: () => void;
  rejectDone: (error: unknown) => void;
};
type HistoryInFlight = {
  tickets: HistoryTicket[];
  controller: AbortController;
  timer: ReturnType<typeof setTimeout>;
  cancelledAbort: boolean;
  done: Promise<void>;
};
type HistoryState = {
  id: string;
  generation: number;
  queued: HistoryTicket[];
  timer?: ReturnType<typeof setTimeout>;
  inFlight?: HistoryInFlight;
  trailing: boolean;
  stale: boolean;
  disposed: boolean;
  lifetime: AbortController;
  latestInfo?: Kilo2Session;
  cache?: { page: MessagePage; expiresAt: number; generation: number };
  lastUsed: number;
};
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

/**
 * Select tickets that must be re-read after the session was marked stale during
 * rendering. Deferred projections are idempotent through the digest cache and
 * must re-read to pick up newer state. Completed immediate projections already
 * resolved `done` and must not re-render: they would emit duplicate updates and
 * lose any retry error.
 */
export function selectStaleHistoryTickets<
  T extends { kind: 'deferred' | 'immediate'; rendered: boolean },
>(tickets: readonly T[]): T[] {
  return tickets.filter(ticket => ticket.kind === 'deferred' || !ticket.rendered);
}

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
  options: KiloEventFeedOptions & {
    readTimeoutMs?: number;
    messageCoalesceMs?: number;
    messageCacheTtlMs?: number;
    maxHistorySessions?: number;
    maxCachedSessions?: number;
    now?: () => number;
  }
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
  const now = options.now ?? (() => Date.now());
  const messageCoalesceMs = options.messageCoalesceMs ?? MESSAGE_COALESCE_MS;
  const messageCacheTtlMs = options.messageCacheTtlMs ?? MESSAGE_CACHE_TTL_MS;
  const maxHistorySessions = Math.max(
    1,
    Math.floor(options.maxHistorySessions ?? MAX_HISTORY_SESSIONS)
  );
  const maxCachedSessions = Math.max(
    1,
    Math.floor(options.maxCachedSessions ?? MAX_CACHED_SESSIONS)
  );
  const sessionCache = new Map<string, { info: Kilo2Session; expiresAt: number }>();
  const emittedSources = new Map<string, string>();
  const historyStates = new Map<string, HistoryState>();
  async function readSession(id: string, forceRefresh: boolean, requestSignal: AbortSignal) {
    if (!forceRefresh) {
      const cached = sessionCache.get(id);
      if (cached && cached.expiresAt > now()) {
        sessionCache.delete(id);
        sessionCache.set(id, cached);
        return cached.info;
      }
      if (cached) {
        sessionCache.delete(id);
        emittedSources.delete(id);
      }
    } else {
      sessionCache.delete(id);
    }
    const info = await session(id, requestSignal);
    if (!signal.aborted) {
      sessionCache.delete(id);
      sessionCache.set(id, { info, expiresAt: now() + SESSION_CACHE_TTL_MS });
      if (sessionCache.size > maxCachedSessions) {
        const oldest = sessionCache.keys().next().value;
        if (oldest !== undefined) {
          sessionCache.delete(oldest);
          emittedSources.delete(oldest);
        }
      }
    }
    return info;
  }
  function emitConversationSource(id: string, info: Kilo2Session, directory: string) {
    if (signal.aborted) return;
    const signature = JSON.stringify(info);
    if (emittedSources.get(id) === signature) return;
    emit(
      'conversation.source',
      { sessionID: id, source: { version: 'v2', session: info } },
      directory
    );
    emittedSources.set(id, signature);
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
  function touchHistoryState(state: HistoryState) {
    state.lastUsed = now();
    historyStates.delete(state.id);
    historyStates.set(state.id, state);
  }
  function pruneHistoryStates() {
    const current = now();
    for (const [id, state] of historyStates) {
      if (state.disposed) {
        historyStates.delete(id);
        continue;
      }
      const hasWork =
        state.inFlight !== undefined ||
        state.timer !== undefined ||
        state.queued.some(ticket => !ticket.cancelled);
      if (hasWork) continue;
      if (!state.cache || state.cache.expiresAt <= current) historyStates.delete(id);
    }
  }
  function disposeHistory(id: string) {
    const state = historyStates.get(id);
    if (!state) return;
    state.disposed = true;
    if (state.timer) {
      clearTimeout(state.timer);
      state.timer = undefined;
    }
    state.lifetime.abort(new Error('Kilo v2 history reconciliation cancelled'));
    const tickets = [...state.queued, ...(state.inFlight?.tickets ?? [])];
    state.queued = [];
    for (const ticket of tickets) {
      ticket.cancelled = true;
      ticket.resolveReady();
      ticket.resolveDone();
    }
    if (state.inFlight) {
      state.inFlight.cancelledAbort = true;
      clearTimeout(state.inFlight.timer);
      state.inFlight.controller.abort(new Error('Kilo v2 history reconciliation cancelled'));
    }
    historyStates.delete(id);
  }
  function evictHistoryStateIfNeeded() {
    pruneHistoryStates();
    while (historyStates.size >= maxHistorySessions) {
      let victim: HistoryState | undefined;
      for (const state of historyStates.values()) {
        const hasWork =
          state.inFlight !== undefined ||
          state.timer !== undefined ||
          state.queued.some(ticket => !ticket.cancelled);
        if (hasWork) continue;
        victim = state;
        break;
      }
      if (victim) {
        historyStates.delete(victim.id);
        continue;
      }
      const oldest = historyStates.values().next().value;
      if (!oldest) break;
      disposeHistory(oldest.id);
    }
  }
  function getHistoryState(id: string) {
    pruneHistoryStates();
    const existing = historyStates.get(id);
    if (existing) {
      touchHistoryState(existing);
      return existing;
    }
    evictHistoryStateIfNeeded();
    const state: HistoryState = {
      id,
      generation: 0,
      queued: [],
      trailing: false,
      stale: false,
      disposed: false,
      lifetime: new AbortController(),
      lastUsed: now(),
    };
    historyStates.set(id, state);
    return state;
  }
  function createHistoryTicket(kind: HistoryTicketKind): HistoryTicket {
    const ready = Promise.withResolvers<void>();
    const done = Promise.withResolvers<void>();
    void done.promise.catch(() => undefined);
    return {
      kind,
      generation: 0,
      cancelled: false,
      committed: false,
      rendered: false,
      ready: ready.promise,
      resolveReady: ready.resolve,
      done: done.promise,
      resolveDone: done.resolve,
      rejectDone: done.reject,
    };
  }
  function commitHistoryTicket(
    ticket: HistoryTicket,
    info: Kilo2Session,
    render: HistoryRender
  ): boolean {
    if (ticket.cancelled) return false;
    ticket.committed = true;
    ticket.info = info;
    ticket.render = render;
    ticket.resolveReady();
    return true;
  }
  function cancelHistoryTicketById(id: string, ticket: HistoryTicket) {
    const state = historyStates.get(id);
    if (state) {
      cancelHistoryTicket(state, ticket);
      return;
    }
    if (ticket.cancelled) return;
    ticket.cancelled = true;
    ticket.resolveReady();
    ticket.resolveDone();
  }
  function discardHistoryTicket(ticket: HistoryTicket) {
    if (!ticket.cancelled) {
      ticket.cancelled = true;
      ticket.resolveReady();
    }
    ticket.resolveDone();
  }
  function compactQueuedHistory(state: HistoryState) {
    let write = 0;
    for (const ticket of state.queued) {
      if (!ticket.cancelled) state.queued[write++] = ticket;
    }
    state.queued.length = write;
  }
  function trimQueuedHistory(state: HistoryState, maxLength: number) {
    compactQueuedHistory(state);
    while (state.queued.length > maxLength) {
      let index = state.queued.findIndex(item => item.kind === 'deferred' && item.committed);
      if (index === -1) index = state.queued.findIndex(item => item.kind === 'deferred');
      if (index === -1) index = 0;
      const [removed] = state.queued.splice(index, 1);
      if (removed) discardHistoryTicket(removed);
    }
  }
  function requeueHistoryTickets(state: HistoryState, tickets: HistoryTicket[]) {
    const requeued: HistoryTicket[] = [];
    let pendingDeferred: HistoryTicket | undefined;
    const flushDeferred = () => {
      if (pendingDeferred) {
        requeued.push(pendingDeferred);
        pendingDeferred = undefined;
      }
    };
    for (const ticket of tickets) {
      if (ticket.cancelled) continue;
      if (ticket.kind === 'deferred') {
        if (pendingDeferred) discardHistoryTicket(pendingDeferred);
        pendingDeferred = ticket;
      } else {
        flushDeferred();
        requeued.push(ticket);
      }
    }
    flushDeferred();
    if (requeued.length > 0) state.queued = [...requeued, ...state.queued];
    trimQueuedHistory(state, MAX_PENDING_HISTORY_REQUESTS);
  }
  function cancelHistoryTicket(state: HistoryState, ticket: HistoryTicket) {
    if (ticket.cancelled) return;
    ticket.cancelled = true;
    ticket.resolveReady();
    ticket.resolveDone();
    const queuedIndex = state.queued.indexOf(ticket);
    if (queuedIndex !== -1) state.queued.splice(queuedIndex, 1);
    const inFlight = state.inFlight;
    if (inFlight?.tickets.includes(ticket)) {
      if (inFlight.tickets.every(item => item.cancelled)) {
        inFlight.cancelledAbort = true;
        clearTimeout(inFlight.timer);
        inFlight.controller.abort(new Error('Kilo v2 read cancelled'));
      }
      return;
    }
    if (!state.inFlight && !state.queued.some(item => !item.cancelled)) {
      if (state.timer) {
        clearTimeout(state.timer);
        state.timer = undefined;
      }
      state.trailing = false;
    }
  }
  function enqueueHistory(id: string, kind: HistoryTicketKind): HistoryTicket {
    const state = getHistoryState(id);
    const ticket = createHistoryTicket(kind);
    state.generation += 1;
    ticket.generation = state.generation;
    compactQueuedHistory(state);
    while (state.queued.length >= MAX_PENDING_HISTORY_REQUESTS) {
      const index = state.queued.findIndex(
        item => item.kind === 'deferred' && !item.cancelled && item.committed
      );
      if (index !== -1) {
        const [removed] = state.queued.splice(index, 1);
        if (removed) discardHistoryTicket(removed);
      } else if (!state.inFlight) {
        if (state.timer) {
          clearTimeout(state.timer);
          state.timer = undefined;
        }
        startHistoryRead(state);
        compactQueuedHistory(state);
      } else {
        const fallback = state.queued.findIndex(item => !item.cancelled);
        if (fallback === -1) {
          compactQueuedHistory(state);
          break;
        }
        const [removed] = state.queued.splice(fallback, 1);
        if (removed) discardHistoryTicket(removed);
      }
    }
    state.queued.push(ticket);
    touchHistoryState(state);
    if (state.inFlight) state.trailing = true;
    else if (kind === 'immediate' || state.trailing) {
      if (state.timer) {
        clearTimeout(state.timer);
        state.timer = undefined;
      }
      startHistoryRead(state);
    } else if (!state.timer) {
      state.timer = setTimeout(() => {
        state.timer = undefined;
        if (!state.disposed) startHistoryRead(state);
      }, messageCoalesceMs);
    }
    return ticket;
  }
  async function renderHistoryBatch(
    state: HistoryState,
    tickets: HistoryTicket[],
    page: MessagePage
  ) {
    let index = 0;
    while (index < tickets.length) {
      const ticket = tickets[index];
      if (ticket.cancelled) {
        ticket.rendered = true;
        if (ticket.kind === 'immediate') ticket.resolveDone();
        index += 1;
        continue;
      }
      if (ticket.kind === 'deferred') {
        let last: HistoryTicket | undefined;
        while (index < tickets.length && tickets[index].kind === 'deferred') {
          const current = tickets[index];
          current.rendered = true;
          if (!current.cancelled && current.render) last = current;
          index += 1;
        }
        if (!last?.render) continue;
        const info = state.latestInfo ?? last.info;
        if (!info) {
          last.rejectDone(new Error('Kilo v2 history projection has no session metadata'));
          continue;
        }
        try {
          await last.render(page, info);
          last.resolveDone();
        } catch (error) {
          last.rejectDone(error);
          if (!state.disposed && !signal.aborted)
            log(
              `kilo2 feed phase=frame_failed error=${error instanceof Error ? error.message : String(error)}`
            );
        }
        continue;
      }
      ticket.rendered = true;
      if (!ticket.render) {
        ticket.resolveDone();
        index += 1;
        continue;
      }
      const info = state.latestInfo ?? ticket.info;
      if (!info) {
        ticket.rejectDone(new Error('Kilo v2 history projection has no session metadata'));
        index += 1;
        continue;
      }
      try {
        await ticket.render(page, info);
        ticket.resolveDone();
      } catch (error) {
        ticket.rejectDone(error);
      }
      index += 1;
    }
  }
  function startHistoryRead(state: HistoryState) {
    if (state.disposed || state.inFlight) return;
    if (state.timer) {
      clearTimeout(state.timer);
      state.timer = undefined;
    }
    const tickets = state.queued;
    state.queued = [];
    state.trailing = false;
    state.stale = false;
    if (!tickets.some(ticket => !ticket.cancelled)) return;
    const controller = new AbortController();
    const timer = setTimeout(() => {
      controller.abort(new Error(`Kilo v2 read timed out after ${readTimeoutMs}ms`));
    }, readTimeoutMs);
    const readSignal = AbortSignal.any([signal, state.lifetime.signal, controller.signal]);
    const batchGeneration = state.generation;
    const batchDone = Promise.withResolvers<void>();
    const inFlight: HistoryInFlight = {
      tickets,
      controller,
      timer,
      cancelledAbort: false,
      done: batchDone.promise,
    };
    state.inFlight = inFlight;
    let readPromise: Promise<MessagePage>;
    try {
      readPromise = messages(state.id, readSignal);
    } catch (error) {
      readPromise = Promise.reject(error);
    }
    void readPromise.catch(() => undefined);
    void (async () => {
      let page: MessagePage | undefined;
      let failure: unknown;
      try {
        page = await readPromise;
      } catch (error) {
        failure = error;
      }
      try {
        if (failure !== undefined) throw failure;
        await Promise.all(tickets.map(ticket => ticket.ready));
        if (state.disposed || state.lifetime.signal.aborted)
          throw new Error('Kilo v2 read cancelled');
        if (!page) throw new Error('Kilo v2 read returned no page');
        if (!tickets.some(ticket => !ticket.cancelled)) {
          state.cache = undefined;
          return;
        }
        const hasImmediate = tickets.some(
          ticket => ticket.kind === 'immediate' && !ticket.cancelled
        );
        const hasNewer = state.stale || state.queued.some(ticket => !ticket.cancelled);
        if (hasNewer && !hasImmediate) {
          requeueHistoryTickets(state, tickets);
          state.cache = undefined;
          return;
        }
        await renderHistoryBatch(state, tickets, page);
        if (state.stale) requeueHistoryTickets(state, selectStaleHistoryTickets(tickets));
        const newerAfterRender = state.stale || state.queued.some(ticket => !ticket.cancelled);
        if (!state.disposed && !signal.aborted && !newerAfterRender) {
          state.cache = {
            page,
            expiresAt: now() + messageCacheTtlMs,
            generation: batchGeneration,
          };
        } else {
          state.cache = undefined;
        }
      } catch (error) {
        failure = error;
        const cancelledByAbort = inFlight.cancelledAbort || state.disposed || signal.aborted;
        for (const ticket of tickets) {
          if (ticket.kind === 'immediate') {
            if (ticket.cancelled) ticket.resolveDone();
            else ticket.rejectDone(error);
          } else if (!ticket.cancelled) ticket.resolveDone();
        }
        if (!cancelledByAbort) {
          state.cache = undefined;
          if (tickets.some(ticket => ticket.kind === 'deferred' && !ticket.cancelled))
            log(
              `kilo2 feed phase=frame_failed error=${error instanceof Error ? error.message : String(error)}`
            );
        }
      } finally {
        clearTimeout(timer);
        if (state.inFlight === inFlight) state.inFlight = undefined;
        if (!state.disposed) {
          state.trailing = false;
          if (state.queued.some(ticket => !ticket.cancelled)) {
            if (!state.timer) {
              state.timer = setTimeout(() => {
                state.timer = undefined;
                if (!state.disposed) startHistoryRead(state);
              }, messageCoalesceMs);
            }
          } else {
            state.stale = false;
            if (state.timer) {
              clearTimeout(state.timer);
              state.timer = undefined;
            }
          }
        }
        batchDone.resolve();
      }
    })();
  }
  async function flushHistory(id: string) {
    const state = historyStates.get(id);
    if (!state || state.disposed) return;
    for (let guard = 0; guard < MAX_PENDING_HISTORY_REQUESTS + 4; guard++) {
      if (!state.inFlight && !state.queued.some(ticket => !ticket.cancelled)) {
        if (state.timer) {
          clearTimeout(state.timer);
          state.timer = undefined;
        }
        return;
      }
      if (!state.inFlight) {
        if (state.timer) {
          clearTimeout(state.timer);
          state.timer = undefined;
        }
        startHistoryRead(state);
      }
      const inFlight = state.inFlight;
      if (!inFlight) return;
      await inFlight.done;
      if (state.disposed) return;
    }
  }
  function clearSessionProjections(id: string) {
    const prefix = `${id}/`;
    for (const key of projected.keys()) if (key.startsWith(prefix)) projected.delete(key);
  }
  function markHistoryStale(id: string) {
    const state = historyStates.get(id);
    if (!state || state.disposed || !state.inFlight) return;
    state.stale = true;
  }
  let opened = false;
  let frames: AsyncGenerator<string> | undefined;

  function createReadScope(...extraSignals: (AbortSignal | undefined)[]) {
    const controller = new AbortController();
    const timers = new Set<ReturnType<typeof setTimeout>>();
    const signals = [
      signal,
      ...extraSignals.filter((item): item is AbortSignal => item !== undefined),
      controller.signal,
    ];
    return {
      signal: AbortSignal.any(signals),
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
  async function projectHistory(
    id: string,
    eventType: string,
    eventData: Record<string, unknown>,
    page: MessagePage,
    info: Kilo2Session,
    scope: ReturnType<typeof createReadScope>
  ) {
    const nativeDirectory = info.location.directory;
    const stepStart = eventType === 'session.step.started';
    // The prompt an assistant message answers is the user message before it.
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
        (eventType !== 'session.inbox.delivered' || message.id !== eventData.inboxID)
      )
        continue;
      // A step start reports only its assistant message and omits parts.
      // It must not suppress a later full projection.
      if (stepStart && message.id !== eventData.assistantMessageID) continue;
      if (role === 'assistant' && parentID === undefined && !parentUnresolved && lookback) {
        const cursor = lookback;
        try {
          const found = await scope.read(() =>
            findEarlierParent(
              id,
              cursor,
              AbortSignal.any([scope.signal, AbortSignal.timeout(2000)])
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
          if (signal.aborted || scope.signal.aborted) throw error;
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
  function createHistoryRender(
    id: string,
    eventType: string,
    eventData: Record<string, unknown>
  ): HistoryRender {
    return async (page, info) => {
      const state = historyStates.get(id);
      const scope = createReadScope(state?.lifetime.signal);
      try {
        await projectHistory(id, eventType, eventData, page, info, scope);
      } finally {
        scope.close();
      }
    };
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
      markHistoryStale(id);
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
    if (event.type.endsWith('.delta')) {
      markHistoryStale(id);
      return;
    }
    if (event.type === 'session.deleted') {
      sessionCache.delete(id);
      emittedSources.delete(id);
      disposeHistory(id);
      clearSessionProjections(id);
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
    const isTerminalEvent =
      event.type === 'session.execution.succeeded' ||
      event.type === 'session.execution.failed' ||
      event.type === 'session.execution.interrupted';
    const isImmediateHistory =
      event.type === 'session.inbox.delivered' ||
      event.type === 'session.step.started' ||
      isTerminalEvent;
    const flushesHistory = refreshSession && event.type !== 'session.execution.started';
    if (flushesHistory || isImmediateHistory) await flushHistory(id);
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
    const historyTicket = readsMessageHistory
      ? enqueueHistory(id, isImmediateHistory ? 'immediate' : 'deferred')
      : undefined;
    try {
      const info = await sessionPromise;
      nativeDirectory = info.location.directory;
      emitConversationSource(id, info, nativeDirectory);
      const historyState = historyStates.get(id);
      if (historyState && !historyState.disposed) historyState.latestInfo = info;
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
      if (historyTicket) {
        const committed = commitHistoryTicket(
          historyTicket,
          info,
          createHistoryRender(id, event.type, event.data)
        );
        if (committed && isImmediateHistory) await historyTicket.done;
      }
    } catch (error) {
      if (historyTicket) cancelHistoryTicketById(id, historyTicket);
      throw error;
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
      if (isTerminalEvent) {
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
      for (const id of [...historyStates.keys()]) disposeHistory(id);
      historyStates.clear();
      sessionCache.clear();
      emittedSources.clear();
      projected.clear();
      emittedPermissions.clear();
      lifetime.abort();
    },
  };
}
