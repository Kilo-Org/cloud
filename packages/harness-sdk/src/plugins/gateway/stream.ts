import { Effect, Stream } from 'effect';
import type { AbortLike, HttpResponse } from '../../core/fetch.js';
import {
  ModelError,
  type ModelEvent,
  type ModelUsage,
  type StopReason,
  zeroUsage,
} from '../../core/model.js';
import { raise } from '../../core/usage.js';
import { sseFeed, type SseFeed } from './sse.js';
import { isFailure, type Wire, type WirePart } from './wire/wire.js';
import { closeIndexed, collectEvent, endingEvent, type OpenCall } from './indexed-calls.js';

/** Where a call gets the handle that cancels it: read off the global, never required. */
interface AbortHandle {
  readonly signal: AbortLike;
  readonly abort: () => void;
}

interface AbortHost {
  readonly AbortController?: new () => AbortHandle;
}

const host: AbortHost = globalThis;
const abortHandle = (): Effect.Effect<AbortHandle | undefined> =>
  Effect.sync(() => (host.AbortController === undefined ? undefined : new host.AbortController()));

/** What one stream collects on the way past, to report when it ends. */
interface Tally {
  usage: ModelUsage;
  model: string | undefined;
  stop: StopReason;
  open: OpenCall | undefined;
  indexed: Map<string, OpenCall> | undefined;
  called: boolean;
  buffered: number;
}

/** Nothing to report from this frame. One value, so no frame allocates a list. */
const nothing: readonly ModelEvent[] = [];

const collect = (tally: Tally, part: WirePart): readonly ModelEvent[] => {
  const event = collectEvent(tally, part);
  return event === undefined ? nothing : [event];
};

const pushPart = (events: ModelEvent[], tally: Tally, part: WirePart): void => {
  const event = collectEvent(tally, part);
  if (event !== undefined) {
    events.push(event);
  }
};

/** What one frame cost, why the model stopped, and where it is now. */
const trackFrame = (state: StreamState, event: unknown): void => {
  const { wire, tally } = state;
  const spent = wire.toUsage(event);
  if (spent !== undefined) {
    tally.usage = raise(tally.usage, spent);
  }
  tally.stop = wire.toStop(event) ?? tally.stop;
  tally.model = wire.toModel?.(event) ?? tally.model;
};

/** Everything one frame says: what it cost, why the model stopped, what it said. */
const read = (state: StreamState, event: unknown): void => {
  trackFrame(state, event);
  const parts = state.wire.toParts?.(event);
  if (parts !== undefined) {
    for (const part of parts) {
      pushPart(state.events, state.tally, part);
    }
    return;
  }
  const part = state.wire.toDelta(event);
  if (part !== undefined) {
    pushPart(state.events, state.tally, part);
  }
};

/** A malformed body or provider failure mid-answer both end the call. */
const appendFrame = (state: StreamState, data: string): void => {
  try {
    const event: unknown = JSON.parse(data);
    if (state.wire.isFailure?.(event) ?? isFailure(event)) {
      throw new ModelError({ reason: 'stream', cause: event });
    }
    read(state, event);
  } catch (error) {
    throw error instanceof ModelError ? error : new ModelError({ reason: 'body', cause: error });
  }
};

/** Only a clean end is corrected: a cut-off answer holds half a call. */
const reasonOf = (stop: StopReason, called: boolean): StopReason =>
  called && stop === 'end' ? 'tools' : stop;

/** The last events: calls still open, cost, and why the model stopped. */
const finalEvents = (tally: Tally): readonly ModelEvent[] => {
  const ended: ModelEvent[] = [];
  const open = endingEvent(tally);
  if (open !== undefined) {
    ended.push(open);
  }
  closeIndexed(tally, ended);
  ended.push({
    kind: 'done',
    usage: tally.usage,
    stop: reasonOf(tally.stop, tally.called),
    ...(tally.model === undefined ? {} : { model: tally.model }),
  });
  return ended;
};

/** The last events, suspended until the stream ends. */
const lastOf = (tally: Tally): Stream.Stream<ModelEvent> =>
  Stream.suspend(() => Stream.fromIterable(finalEvents(tally)));

const failWith = (reason: 'stream' | 'transport', cause: unknown): ModelError =>
  cause instanceof ModelError ? cause : new ModelError({ reason, cause });

interface StreamState {
  readonly iterator: AsyncIterator<string>;
  readonly feed: SseFeed;
  readonly wire: Wire;
  readonly tally: Tally;
  readonly handle: AbortHandle | undefined;
  events: ModelEvent[];
}

interface BatchResult {
  readonly done: boolean;
  readonly value: readonly ModelEvent[];
}

const readChunk = async (iterator: AsyncIterator<string>): Promise<IteratorResult<string>> => {
  try {
    return await iterator.next();
  } catch (error) {
    throw new ModelError({ reason: 'transport', cause: error });
  }
};

const nextBatch = async (state: StreamState): Promise<BatchResult> => {
  const step = await readChunk(state.iterator);
  if (step.done === true) {
    return { done: true, value: finalEvents(state.tally) };
  }
  const events: ModelEvent[] = [];
  state.events = events;
  try {
    state.feed(step.value, data => {
      appendFrame(state, data);
    });
  } catch (error) {
    throw failWith('stream', error);
  }
  return { done: false, value: events.length === 0 ? nothing : events };
};

const batchesOf = (state: StreamState): AsyncIterable<readonly ModelEvent[]> => {
  const { iterator, handle } = state;
  let finished = false;
  return {
    [Symbol.asyncIterator]: () => ({
      next: async () => {
        if (finished) {
          return { done: true, value: undefined };
        }
        const result = await nextBatch(state);
        if (!result.done) {
          return { done: false, value: result.value };
        }
        finished = true;
        const { value } = result;
        return value.length === 0 ? { done: true, value: undefined } : { done: false, value };
      },
      return: async () => {
        if (finished) {
          return { done: true, value: undefined };
        }
        finished = true;
        // Abort the pending read before awaiting the generator's own return.
        handle?.abort();
        if (iterator.return !== undefined) {
          await iterator.return();
        }
        return { done: true, value: undefined };
      },
    }),
  };
};

/** The handle lives as long as the stream: dropping it stops generation. */
const modelStream = (
  selected: Effect.Effect<Wire, ModelError>,
  send: (wire: Wire, handle: AbortHandle | undefined) => Effect.Effect<HttpResponse, ModelError>
): Stream.Stream<ModelEvent, ModelError> =>
  Stream.unwrap(
    Effect.gen(function* () {
      const handle = yield* Effect.acquireRelease(abortHandle(), held =>
        Effect.sync(() => held?.abort())
      );
      const tally: Tally = {
        usage: zeroUsage,
        model: undefined,
        stop: 'unknown',
        open: undefined,
        indexed: undefined,
        called: false,
        buffered: 0,
      };
      const wire = yield* selected;
      const response = yield* send(wire, handle);
      const body = response.stream;
      if (body === undefined) {
        return yield* Effect.fail(
          new ModelError({ reason: 'transport', cause: 'the caller supplied no stream' })
        );
      }
      const iterator = yield* Effect.try({
        try: () => body()[Symbol.asyncIterator](),
        catch: cause => new ModelError({ reason: 'transport', cause }),
      });
      const state: StreamState = {
        iterator,
        feed: sseFeed(),
        wire,
        tally,
        handle,
        events: [],
      };
      return Stream.fromAsyncIterable(batchesOf(state), cause => failWith('transport', cause)).pipe(
        Stream.flattenIterable
      );
    })
  );

export { collect, lastOf, modelStream };
export type { AbortHandle, Tally };
