import { Effect, Stream } from 'effect';
import { expect, it } from 'vitest';
import { ModelError, zeroUsage, type ModelEvent } from '../../core/model.js';
import { limits } from './indexed-calls.js';
import { collect, lastOf, type Tally } from './stream.js';

const tally = (): Tally => ({
  usage: zeroUsage,
  model: undefined,
  stop: 'unknown',
  open: undefined,
  indexed: undefined,
  called: false,
  buffered: 0,
});

const start = (
  state: Tally,
  call: { readonly id: string; readonly name?: string; readonly text?: string }
) =>
  collect(state, {
    kind: 'callStart',
    id: call.id,
    name: call.name ?? 'run',
    ...(call.text === undefined ? {} : { text: call.text }),
  });

const closeAtEnd = (state: Tally): Promise<readonly ModelEvent[]> =>
  Effect.runPromise(Effect.map(Stream.runCollect(lastOf(state)), events => [...events]));

it('charges a sequential call id, name and text and releases them on close', () => {
  const state = tally();
  const id = 'i'.repeat(3 * 1024 * 1024);
  start(state, { id, name: 'run', text: '{}' });
  expect(state.buffered).toBe(id.length + 3 + 2);
  const events = collect(state, { kind: 'callEnd' });
  expect(state.buffered).toBe(0);
  expect(events).toEqual([{ kind: 'toolCall', call: { id, name: 'run', arguments: '{}' } }]);
});

it('closes the open sequential call before charging the next one', () => {
  const state = tally();
  const id = 'i'.repeat(3 * 1024 * 1024);
  start(state, { id });
  const events = start(state, { id });
  expect(state.buffered).toBe(id.length + 3);
  expect(events).toEqual([{ kind: 'toolCall', call: { id, name: 'run', arguments: '' } }]);
});

it('charges sequential argument fragments to the open buffer', () => {
  const state = tally();
  start(state, { id: 'call' });
  const text = 'a'.repeat(3 * 1024 * 1024);
  const events = collect(state, { kind: 'callArguments', text });
  expect(events).toEqual([]);
  expect(state.buffered).toBe(4 + 3 + text.length);
});

it('fails when sequential call arguments accumulate past the limit', () => {
  const state = tally();
  start(state, { id: 'call' });
  const chunk = 'a'.repeat(limits.args / 2 + 1);
  collect(state, { kind: 'callArguments', text: chunk });
  expect(() => collect(state, { kind: 'callArguments', text: chunk })).toThrow(ModelError);
});

it('counts the sequential call id toward the open buffer limit', () => {
  const state = tally();
  const id = 'i'.repeat(limits.open - limits.args + 1);
  start(state, { id });
  const text = 'a'.repeat(limits.args);
  expect(() => collect(state, { kind: 'callArguments', text })).toThrow(ModelError);
});

it('routes keyed frames through the indexed collector', () => {
  const state = tally();
  collect(state, { kind: 'callStart', id: 'c', name: 'run', key: 'k' });
  collect(state, { kind: 'callArguments', text: '{}', key: 'k' });
  const events = collect(state, { kind: 'callEnd', key: 'k' });
  expect(events).toEqual([{ kind: 'toolCall', call: { id: 'c', name: 'run', arguments: '{}' } }]);
  expect(state.buffered).toBe(0);
});

it('closes an open sequential call at stream end and releases its buffer', async () => {
  const state = tally();
  const id = 'i'.repeat(3 * 1024 * 1024);
  start(state, { id });
  const events = await closeAtEnd(state);
  expect(events.map(event => event.kind)).toEqual(['toolCall', 'done']);
  expect(state.buffered).toBe(0);
});

it('closes open indexed calls at stream end and releases their buffer', async () => {
  const state = tally();
  const id = 'i'.repeat(3 * 1024 * 1024);
  collect(state, { kind: 'callStart', id, name: 'run', key: 'a' });
  collect(state, { kind: 'callStart', id, name: 'run', key: 'b' });
  const events = await closeAtEnd(state);
  expect(events.filter(event => event.kind === 'toolCall')).toHaveLength(2);
  expect(state.buffered).toBe(0);
  expect(state.indexed?.size ?? 0).toBe(0);
});
