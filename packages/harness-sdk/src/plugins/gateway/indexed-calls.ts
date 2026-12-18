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

interface CallSize {
  readonly name: number;
  readonly text: number;
}

/** Generous bounds on what one stream may keep buffered for open tool calls. */
const limits = {
  name: 64 * 1024,
  args: 4 * 1024 * 1024,
  open: 8 * 1024 * 1024,
  indexed: 64,
} as const;

type CallPart = Extract<WirePart, { readonly kind: 'callStart' | 'callArguments' | 'callEnd' }>;
const nothing: readonly ModelEvent[] = [];

const checkCallSize = (buffered: number, previous: number, size: CallSize): number => {
  if (size.name > limits.name) {
    throw new ModelError({
      reason: 'stream',
      cause: `tool call name exceeded ${limits.name} characters`,
    });
  }
  if (size.text > limits.args) {
    throw new ModelError({
      reason: 'stream',
      cause: `tool call arguments exceeded ${limits.args} characters`,
    });
  }
  const next = buffered - previous + size.name + size.text;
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

const startIndexed = (
  tally: IndexedCalls,
  part: Extract<CallPart, { readonly kind: 'callStart' }>,
  key: string
): readonly ModelEvent[] => {
  tally.indexed ??= new Map<string, OpenCall>();
  const held = tally.indexed.get(key);
  if (held === undefined && tally.indexed.size >= limits.indexed) {
    throw new ModelError({
      reason: 'stream',
      cause: `open indexed tool calls exceeded ${limits.indexed}`,
    });
  }
  const text = part.text ?? '';
  const previous = held === undefined ? 0 : held.name.length + held.text.length;
  tally.buffered = checkCallSize(tally.buffered, previous, {
    name: part.name.length,
    text: text.length,
  });
  tally.called = true;
  tally.indexed.set(key, { id: part.id, name: part.name, text });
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
    tally.buffered = checkCallSize(tally.buffered, held.name.length + held.text.length, {
      name: held.name.length,
      text: text.length,
    });
    held.text = text;
  }
  if (held !== undefined) {
    tally.buffered -= held.name.length + held.text.length;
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
  tally.buffered = checkCallSize(tally.buffered, held.name.length + held.text.length, {
    name: held.name.length + name.length,
    text: held.text.length + part.text.length,
  });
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
export { checkCallSize, closed, indexedCall, limits };
