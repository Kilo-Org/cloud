import { expect, it } from 'vitest';
import { ModelError } from '../../core/model.js';
import { indexedCall, limits } from './indexed-calls.js';

const tally = () => ({ indexed: undefined, called: false, buffered: 0 });
const open = (
  state: ReturnType<typeof tally>,
  call: {
    readonly key: string;
    readonly id: string;
    readonly name?: string;
    readonly text?: string;
  }
) =>
  indexedCall(
    state,
    {
      kind: 'callStart',
      id: call.id,
      name: call.name ?? 'run',
      ...(call.text === undefined ? {} : { text: call.text }),
    },
    call.key
  );

it('fails when too many indexed tool calls are open', () => {
  const state = tally();
  for (let count = 0; count < limits.indexed; count += 1) {
    open(state, { key: `${count}`, id: `${count}` });
  }
  expect(() => open(state, { key: 'over', id: 'over' })).toThrow(ModelError);
});

it('fails when an indexed tool call name exceeds the limit', () => {
  const state = tally();
  open(state, { key: 'n', id: 'n', name: '' });
  indexedCall(state, { kind: 'callArguments', text: '', name: 'n'.repeat(limits.name) }, 'n');
  const long = { kind: 'callArguments' as const, text: '', name: 'n' };
  expect(() => indexedCall(state, long, 'n')).toThrow(ModelError);
});

it('fails when indexed call arguments accumulate past the limit', () => {
  const state = tally();
  open(state, { key: 'c', id: 'c' });
  const chunk = 'a'.repeat(limits.args / 2 + 1);
  indexedCall(state, { kind: 'callArguments', text: chunk }, 'c');
  expect(() => indexedCall(state, { kind: 'callArguments', text: chunk }, 'c')).toThrow(ModelError);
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
  indexedCall(state, { kind: 'callEnd' }, 'a');
  expect(state.buffered).toBe(id.length + 3);
});

it('frees the released buffer for another indexed call', () => {
  const state = tally();
  const id = 'i'.repeat(3 * 1024 * 1024);
  open(state, { key: 'a', id });
  open(state, { key: 'b', id });
  indexedCall(state, { kind: 'callEnd' }, 'a');
  open(state, { key: 'c', id });
  expect(state.buffered).toBe(2 * (id.length + 3));
  expect(() => open(state, { key: 'd', id })).toThrow(ModelError);
});

it('charges appended name and argument fragments to the open buffer', () => {
  const state = tally();
  open(state, { key: 'k', id: 'id', name: '' });
  indexedCall(state, { kind: 'callArguments', text: 'abc', name: 'run' }, 'k');
  expect(state.buffered).toBe(2 + 3 + 3);
});

it('checks arguments supplied on the closing frame before releasing them', () => {
  const state = tally();
  const id = 'i'.repeat(limits.open - limits.args + 1);
  open(state, { key: 'k', id });
  const end = { kind: 'callEnd' as const, emptyArguments: 'a'.repeat(limits.args) };
  expect(() => indexedCall(state, end, 'k')).toThrow(ModelError);
});

it('attaches closing-frame arguments to the call and releases its buffer', () => {
  const state = tally();
  open(state, { key: 'k', id: 'c' });
  const events = indexedCall(state, { kind: 'callEnd', emptyArguments: '{}' }, 'k');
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
