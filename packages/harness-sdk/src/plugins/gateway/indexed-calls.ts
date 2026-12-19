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

const closed = (held: OpenCall | undefined): readonly ModelEvent[] =>
  held === undefined
    ? nothing
    : [{ kind: 'toolCall', call: { id: held.id, name: held.name, arguments: held.text } }];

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
): readonly ModelEvent[] => {
  const indexed = openIndexed(tally, key);
  const held = indexed.get(key);
  const text = part.text ?? '';
  const previous = held === undefined ? 0 : callChars(held);
  const next = tally.buffered - previous + part.id.length + part.name.length + text.length;
  tally.buffered = checkCallSize(next, part.name.length, text.length);
  tally.called = true;
  indexed.set(key, { id: part.id, name: part.name, text });
  return closed(held);
};

const endIndexed = (
  tally: IndexedCalls,
  part: Extract<CallPart, { readonly kind: 'callEnd' }>,
  key: string
): readonly ModelEvent[] => {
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
  return closed(held);
};

const appendIndexed = (
  tally: IndexedCalls,
  held: OpenCall,
  part: Extract<CallPart, { readonly kind: 'callArguments' }>
): readonly ModelEvent[] => {
  const name = part.name ?? '';
  const next = tally.buffered + name.length + part.text.length;
  tally.buffered = checkCallSize(
    next,
    held.name.length + name.length,
    held.text.length + part.text.length
  );
  held.name += name;
  held.text += part.text;
  return nothing;
};

const indexedCall = (tally: IndexedCalls, part: CallPart, key: string): readonly ModelEvent[] => {
  switch (part.kind) {
    case 'callStart': {
      return startIndexed(tally, part, key);
    }
    case 'callArguments': {
      const held = tally.indexed?.get(key);
      return held === undefined ? nothing : appendIndexed(tally, held, part);
    }
    case 'callEnd': {
      return endIndexed(tally, part, key);
    }
  }
};

export type { OpenCall };
export { callChars, checkCallSize, closed, indexedCall, limits };
