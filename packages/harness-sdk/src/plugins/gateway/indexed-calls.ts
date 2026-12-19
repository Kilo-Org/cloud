import { ModelError, type ModelEvent } from '../../core/model.js';
import type { WirePart } from './wire/wire.js';

interface OpenCall {
  readonly id: string;
  name: string;
  text: string;
}

interface IndexedCalls {
  indexed: Map<string, OpenCall> | undefined;
  called: boolean;
  /** Characters buffered across all open tool calls, sequential and indexed. */
  buffered: number;
}

/** The call state shared by sequential and indexed collection. */
interface CallState extends IndexedCalls {
  open: OpenCall | undefined;
}

type CallStart = Extract<WirePart, { readonly kind: 'callStart' }>;

const callChars = (held: OpenCall): number => held.id.length + held.name.length + held.text.length;

/** Generous bounds on what one stream may keep buffered for open tool calls. */
const limits = {
  name: 64 * 1024,
  args: 4 * 1024 * 1024,
  open: 8 * 1024 * 1024,
  indexed: 64,
} as const;

type CallPart = Extract<WirePart, { readonly kind: 'callStart' | 'callArguments' | 'callEnd' }>;
const nothing: readonly ModelEvent[] = [];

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

const closed = (held: OpenCall | undefined): readonly ModelEvent[] => {
  const event = closedEvent(held);
  return event === undefined ? nothing : [event];
};

/** Closes whatever call is open, and leaves nothing open behind it. */
const endingEvent = (tally: CallState): ModelEvent | undefined => {
  const held = tally.open;
  tally.open = undefined;
  if (held !== undefined) {
    tally.buffered -= callChars(held);
  }
  return closedEvent(held);
};

const startSequential = (tally: CallState, part: CallStart): ModelEvent | undefined => {
  const ended = endingEvent(tally);
  const text = part.text ?? '';
  const next = tally.buffered + part.id.length + part.name.length + text.length;
  tally.buffered = checkCallSize(next, part.name.length, text.length);
  tally.open = { id: part.id, name: part.name, text };
  tally.called = true;
  return ended;
};

const appendSequential = (tally: CallState, held: OpenCall, text: string): void => {
  const next = tally.buffered + text.length;
  tally.buffered = checkCallSize(next, held.name.length, held.text.length + text.length);
  held.text += text;
};

const collectSequentialEvent = (tally: CallState, part: WirePart): ModelEvent | undefined => {
  switch (part.kind) {
    case 'callStart': {
      return startSequential(tally, part);
    }
    case 'callArguments': {
      const held = tally.open;
      if (held === undefined) {
        return undefined;
      }
      appendSequential(tally, held, part.text);
      return undefined;
    }
    case 'callEnd': {
      return endingEvent(tally);
    }
    case 'delta':
    case 'reasoning':
    case 'redacted': {
      return part;
    }
  }
};

/** Collects each tool call's pieces into one event; everything else passes through. */
const collectEvent = (tally: CallState, part: WirePart): ModelEvent | undefined => {
  if (
    (part.kind === 'callStart' || part.kind === 'callArguments' || part.kind === 'callEnd') &&
    part.key !== undefined
  ) {
    return indexedCallEvent(tally, part, part.key);
  }
  return collectSequentialEvent(tally, part);
};

/** Closes every interleaved call still open at the end of a stream. */
const closeIndexed = (tally: IndexedCalls, ended: ModelEvent[]): void => {
  for (const held of tally.indexed?.values() ?? []) {
    const event = closedEvent(held);
    if (event !== undefined) {
      ended.push(event);
    }
    tally.buffered -= callChars(held);
  }
  tally.indexed?.clear();
};

const openIndexed = (tally: IndexedCalls, key: string): Map<string, OpenCall> => {
  const indexed = tally.indexed ?? new Map<string, OpenCall>();
  tally.indexed = indexed;
  if (indexed.get(key) === undefined && indexed.size >= limits.indexed) {
    throw new ModelError({
      reason: 'stream',
      cause: `open indexed tool calls exceeded ${limits.indexed}`,
    });
  }
  return indexed;
};

const startIndexed = (
  tally: IndexedCalls,
  part: Extract<CallPart, { readonly kind: 'callStart' }>,
  key: string
): ModelEvent | undefined => {
  const indexed = openIndexed(tally, key);
  const held = indexed.get(key);
  const text = part.text ?? '';
  const previous = held === undefined ? 0 : callChars(held);
  const next = tally.buffered - previous + part.id.length + part.name.length + text.length;
  tally.buffered = checkCallSize(next, part.name.length, text.length);
  tally.called = true;
  indexed.set(key, { id: part.id, name: part.name, text });
  return closedEvent(held);
};

const endIndexed = (
  tally: IndexedCalls,
  part: Extract<CallPart, { readonly kind: 'callEnd' }>,
  key: string
): ModelEvent | undefined => {
  const held = tally.indexed?.get(key);
  if (held !== undefined && held.text.length === 0 && part.emptyArguments !== undefined) {
    const text = part.emptyArguments;
    tally.buffered = checkCallSize(tally.buffered + text.length, held.name.length, text.length);
    held.text = text;
  }
  if (held !== undefined) {
    tally.buffered -= callChars(held);
    tally.indexed?.delete(key);
  }
  return closedEvent(held);
};

const appendIndexed = (
  tally: IndexedCalls,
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

const indexedCallEvent = (
  tally: IndexedCalls,
  part: CallPart,
  key: string
): ModelEvent | undefined => {
  switch (part.kind) {
    case 'callStart': {
      return startIndexed(tally, part, key);
    }
    case 'callArguments': {
      const held = tally.indexed?.get(key);
      if (held === undefined) {
        return undefined;
      }
      appendIndexed(tally, held, part);
      return undefined;
    }
    case 'callEnd': {
      return endIndexed(tally, part, key);
    }
  }
};

const indexedCall = (tally: IndexedCalls, part: CallPart, key: string): readonly ModelEvent[] => {
  const event = indexedCallEvent(tally, part, key);
  return event === undefined ? nothing : [event];
};

export type { OpenCall };
export {
  callChars,
  checkCallSize,
  closeIndexed,
  closed,
  closedEvent,
  collectEvent,
  endingEvent,
  indexedCall,
  indexedCallEvent,
  limits,
};
