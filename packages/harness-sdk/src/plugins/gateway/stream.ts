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
import { isFailure, type Wire, type WirePart } from './wire/wire.js';

interface OpenCall {
  readonly id: string;
  name: string;
  text: string;
}

/** The key for calls that arrive without one; only one such call is open. */
const sequential = Symbol('sequential');
type CallKey = string | typeof sequential;

/** What one stream collects on the way past, to report when it ends. */
interface Tally {
  usage: ModelUsage;
  model: string | undefined;
  stop: StopReason;
  calls: Map<CallKey, OpenCall> | undefined;
  called: boolean;
  /** Characters buffered across all open tool calls. */
  buffered: number;
}

/** Generous bounds on what one stream may keep buffered for open tool calls. */
const limits = {
  name: 64 * 1024,
  args: 4 * 1024 * 1024,
  open: 8 * 1024 * 1024,
  indexed: 64,
} as const;

type CallPart = Extract<WirePart, { readonly kind: 'callStart' | 'callArguments' | 'callEnd' }>;

const callChars = (held: OpenCall): number => held.id.length + held.name.length + held.text.length;

const checkCallSize = (next: number, name: number, text: number): number => {
  if (name > limits.name) {
    throw new ModelError({
      reason: 'stream',
      cause: `tool call name exceeded ${limits.name} characters`,
    });
  }
  if (text > limits.args) {
    throw new ModelError({
      reason: 'stream',
      cause: `tool call arguments exceeded ${limits.args} characters`,
    });
  }
  if (next > limits.open) {
    throw new ModelError({
      reason: 'stream',
      cause: `open tool calls exceeded ${limits.open} characters`,
    });
  }
  return next;
};

const closedEvent = (held: OpenCall | undefined): ModelEvent | undefined =>
  held === undefined
    ? undefined
    : { kind: 'toolCall', call: { id: held.id, name: held.name, arguments: held.text } };

const openCall = (tally: Tally, key: CallKey): Map<CallKey, OpenCall> => {
  const calls = tally.calls ?? new Map<CallKey, OpenCall>();
  tally.calls = calls;
  if (key !== sequential && calls.get(key) === undefined) {
    const keyed = calls.has(sequential) ? calls.size - 1 : calls.size;
    if (keyed >= limits.indexed) {
      throw new ModelError({
        reason: 'stream',
        cause: `open indexed tool calls exceeded ${limits.indexed}`,
      });
    }
  }
  return calls;
};

const startCall = (
  tally: Tally,
  part: Extract<CallPart, { readonly kind: 'callStart' }>,
  key: CallKey
): ModelEvent | undefined => {
  const calls = openCall(tally, key);
  const held = calls.get(key);
  const text = part.text ?? '';
  const previous = held === undefined ? 0 : callChars(held);
  const next = tally.buffered - previous + part.id.length + part.name.length + text.length;
  tally.buffered = checkCallSize(next, part.name.length, text.length);
  tally.called = true;
  calls.set(key, { id: part.id, name: part.name, text });
  return closedEvent(held);
};

const appendCall = (
  tally: Tally,
  held: OpenCall,
  part: Extract<CallPart, { readonly kind: 'callArguments' }>
): void => {
  const name = part.name ?? '';
  const next = tally.buffered + name.length + part.text.length;
  tally.buffered = checkCallSize(
    next,
    held.name.length + name.length,
    held.text.length + part.text.length
  );
  held.name += name;
  held.text += part.text;
};

const endCall = (
  tally: Tally,
  part: Extract<CallPart, { readonly kind: 'callEnd' }>,
  key: CallKey
): ModelEvent | undefined => {
  const held = tally.calls?.get(key);
  if (held !== undefined && held.text.length === 0 && part.emptyArguments !== undefined) {
    const text = part.emptyArguments;
    tally.buffered = checkCallSize(tally.buffered + text.length, held.name.length, text.length);
    held.text = text;
  }
  if (held !== undefined) {
    tally.buffered -= callChars(held);
    tally.calls?.delete(key);
  }
  return closedEvent(held);
};

const callEvent = (tally: Tally, part: CallPart, key: CallKey): ModelEvent | undefined => {
  switch (part.kind) {
    case 'callStart': {
      return startCall(tally, part, key);
    }
    case 'callArguments': {
      const held = tally.calls?.get(key);
      if (held === undefined) {
        return undefined;
      }
      appendCall(tally, held, part);
      return undefined;
    }
    case 'callEnd': {
      return endCall(tally, part, key);
    }
  }
};

/** Collects each tool call's pieces into one event; everything else passes through. */
const collectEvent = (tally: Tally, part: WirePart): ModelEvent | undefined => {
  switch (part.kind) {
    case 'callStart':
    case 'callArguments':
    case 'callEnd': {
      const key = part.key ?? sequential;
      return callEvent(tally, part, key);
    }
    case 'delta':
    case 'reasoning':
    case 'redacted': {
      return part;
    }
  }
};

/** Closes every call still open at the end of a stream. */
const closeCalls = (tally: Tally, ended: ModelEvent[]): void => {
  for (const held of tally.calls?.values() ?? []) {
    ended.push({ kind: 'toolCall', call: { id: held.id, name: held.name, arguments: held.text } });
    tally.buffered -= callChars(held);
  }
  tally.calls?.clear();
};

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
        calls: undefined,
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
