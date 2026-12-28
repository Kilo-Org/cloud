import { Effect, Stream } from 'effect';
import { expect, it } from 'vitest';
import { ModelError, zeroUsage, type ModelEvent } from '../../core/model.js';
import { collect, lastOf, limits, type Tally } from './stream.js';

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

const open = (
  state: Tally,
  call: {
    readonly key: string;
    readonly id: string;
    readonly name?: string;
    readonly text?: string;
  }
) =>
  collect(state, {
    kind: 'callStart',
    id: call.id,
    name: call.name ?? 'run',
    key: call.key,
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

it('keeps sequential and keyed calls separate and closes both at stream end', async () => {
  const state = tally();
  start(state, { id: 'seq' });
  collect(state, { kind: 'callStart', id: 'keyed', name: 'run', key: 'k' });
  collect(state, { kind: 'callArguments', text: '{}', key: 'k' });
  const events = collect(state, { kind: 'callEnd', key: 'k' });
  expect(events).toEqual([
    { kind: 'toolCall', call: { id: 'keyed', name: 'run', arguments: '{}' } },
  ]);
  expect(state.buffered).toBe('seq'.length + 3);
  const final = await closeAtEnd(state);
  expect(final.filter(event => event.kind === 'toolCall')).toEqual([
    { kind: 'toolCall', call: { id: 'seq', name: 'run', arguments: '' } },
  ]);
  expect({ buffered: state.buffered, indexed: state.indexed?.size ?? 0 }).toEqual({
    buffered: 0,
    indexed: 0,
  });
});

it('fails when too many indexed tool calls are open', () => {
  const state = tally();
  for (let count = 0; count < limits.indexed; count += 1) {
    open(state, { key: `${count}`, id: `${count}` });
  }
  expect(() => open(state, { key: 'over', id: 'over' })).toThrow(ModelError);
});

it('counts the open sequential call apart from the indexed call limit', () => {
  const state = tally();
  start(state, { id: 'seq' });
  for (let count = 0; count < limits.indexed; count += 1) {
    open(state, { key: `${count}`, id: `${count}` });
  }
  expect(() => open(state, { key: 'over', id: 'over' })).toThrow(ModelError);
});

it('fails when an indexed tool call name exceeds the limit', () => {
  const state = tally();
  open(state, { key: 'n', id: 'n', name: '' });
  collect(state, { kind: 'callArguments', text: '', name: 'n'.repeat(limits.name), key: 'n' });
  const long = { kind: 'callArguments' as const, text: '', name: 'n', key: 'n' };
  expect(() => collect(state, long)).toThrow(ModelError);
});

it('fails when indexed call arguments accumulate past the limit', () => {
  const state = tally();
  open(state, { key: 'c', id: 'c' });
  const chunk = 'a'.repeat(limits.args / 2 + 1);
  collect(state, { kind: 'callArguments', text: chunk, key: 'c' });
  expect(() => collect(state, { kind: 'callArguments', text: chunk, key: 'c' })).toThrow(
    ModelError
  );
});

it('fails when open tool calls buffer more than the limit', () => {
  const state = tally();
  const text = 'a'.repeat(3 * 1024 * 1024);
  open(state, { key: '1', id: '1', text });
  open(state, { key: '2', id: '2', text });
  expect(() => open(state, { key: '3', id: '3', text })).toThrow(ModelError);
});

it('charges an indexed call id to the buffer and frees it on close', () => {
  const state = tally();
  const id = 'i'.repeat(3 * 1024 * 1024);
  open(state, { key: 'a', id });
  open(state, { key: 'b', id });
  expect(state.buffered).toBe(2 * (id.length + 3));
  expect(() => open(state, { key: 'c', id })).toThrow(ModelError);
  collect(state, { kind: 'callEnd', key: 'a' });
  expect(state.buffered).toBe(id.length + 3);
});

it('frees the released buffer for another indexed call', () => {
  const state = tally();
  const id = 'i'.repeat(3 * 1024 * 1024);
  open(state, { key: 'a', id });
  open(state, { key: 'b', id });
  collect(state, { kind: 'callEnd', key: 'a' });
  open(state, { key: 'c', id });
  expect(state.buffered).toBe(2 * (id.length + 3));
  expect(() => open(state, { key: 'd', id })).toThrow(ModelError);
});

it('charges appended name and argument fragments to the open buffer', () => {
  const state = tally();
  open(state, { key: 'k', id: 'id', name: '' });
  collect(state, { kind: 'callArguments', text: 'abc', name: 'run', key: 'k' });
  expect(state.buffered).toBe(2 + 3 + 3);
});

it('checks arguments supplied on the closing frame before releasing them', () => {
  const state = tally();
  const id = 'i'.repeat(limits.open - limits.args + 1);
  open(state, { key: 'k', id });
  const end = { kind: 'callEnd' as const, key: 'k', emptyArguments: 'a'.repeat(limits.args) };
  expect(() => collect(state, end)).toThrow(ModelError);
});

it('attaches closing-frame arguments to the call and releases its buffer', () => {
  const state = tally();
  open(state, { key: 'k', id: 'c' });
  const events = collect(state, { kind: 'callEnd', key: 'k', emptyArguments: '{}' });
  expect(events).toEqual([{ kind: 'toolCall', call: { id: 'c', name: 'run', arguments: '{}' } }]);
  expect(state.buffered).toBe(0);
});

it('replaces an open indexed call and charges only the replacement', () => {
  const state = tally();
  open(state, { key: 'k', id: 'first', name: 'run', text: 'x' });
  const events = open(state, { key: 'k', id: 'next', name: 'run', text: 'y' });
  expect(events).toEqual([
    { kind: 'toolCall', call: { id: 'first', name: 'run', arguments: 'x' } },
  ]);
  expect(state.buffered).toBe('next'.length + 'run'.length + 'y'.length);
});
