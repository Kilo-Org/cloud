import { Effect, Stream } from 'effect';
import type { HttpResponse } from '../../core/fetch.js';
import {
  ModelError,
  type ModelEvent,
  type ModelUsage,
  type StopReason,
  zeroUsage,
} from '../../core/model.js';
import { raise } from '../../core/usage.js';
import { abortHandle, type AbortHandle } from './http.js';
import { sseFeed, type SseFeed } from './sse.js';
import { closeCalls, collectEvent, limits, type CallState } from './tool-calls.js';
import { isFailure, type Wire, type WirePart } from './wire/wire.js';

/** What one stream collects on the way past, to report when it ends. */
interface Tally extends CallState {
  usage: ModelUsage;
  model: string | undefined;
  stop: StopReason;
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

const pushParts = (events: ModelEvent[], tally: Tally, parts: readonly WirePart[]): void => {
  for (const part of parts) {
    pushPart(events, tally, part);
  }
};

const readCombined = (
  state: StreamState,
  event: unknown,
  readFrame: NonNullable<Wire['readFrame']>
): void => {
  const frame = readFrame(event);
  const { tally } = state;
  if (frame.usage !== undefined) {
    tally.usage = raise(tally.usage, frame.usage);
  }
  tally.stop = frame.stop ?? tally.stop;
  tally.model = frame.model ?? tally.model;
  if (frame.parts !== undefined) {
    pushParts(state.events, tally, frame.parts);
  } else if (frame.part !== undefined) {
    pushPart(state.events, tally, frame.part);
  }
};

const readLegacy = (state: StreamState, event: unknown): void => {
  const { wire, events, tally } = state;
  trackFrame(state, event);
  const parts = wire.toParts?.(event);
  if (parts !== undefined) {
    pushParts(events, tally, parts);
    return;
  }
  const part = wire.toDelta(event);
  if (part !== undefined) {
    pushPart(events, tally, part);
  }
};

/** Everything one frame says: what it cost, why the model stopped, what it said. */
const read = (state: StreamState, event: unknown): void => {
  const { readFrame } = state.wire;
  if (readFrame !== undefined) {
    readCombined(state, event, readFrame);
    return;
  }
  readLegacy(state, event);
};

/**
 * A malformed body or provider failure mid-answer both end the call. Neither
 * cause carries the frame: a provider can echo the prompt or a credential in it.
 */
const appendFrame = (state: StreamState, data: string): void => {
  try {
    const event: unknown = JSON.parse(data);
    if (state.wire.isFailure?.(event) ?? isFailure(event)) {
      throw new ModelError({ reason: 'stream', cause: 'The provider failed during the answer' });
    }
    read(state, event);
  } catch (error) {
    throw error instanceof ModelError
      ? error
      : new ModelError({ reason: 'body', cause: 'A frame of the answer could not be read' });
  }
};

/** Only a clean end is corrected: a cut-off answer holds half a call. */
const reasonOf = (stop: StopReason, called: boolean): StopReason =>
  called && stop === 'end' ? 'tools' : stop;

/** The last events: calls still open, cost, and why the model stopped. */
const finalEvents = (tally: Tally): readonly ModelEvent[] => {
  const ended: ModelEvent[] = [];
  closeCalls(tally, ended);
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

export { collect, lastOf, limits, modelStream };
export type { Tally };
