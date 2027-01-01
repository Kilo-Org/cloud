import { Effect, Schedule, Stream } from 'effect';
import { expect, it, vi } from 'vitest';
import { fakeFetch, sampleRequest, sse } from '../gateway/fake.js';
import { completionsWire } from '../gateway/wire/completions.js';
import { isChatCall, isIndexedChatCall, readChatFrame } from '../gateway/wire/events-chat.js';
import { isIndexedMessageCall, isMessagesCallStart } from '../gateway/wire/events-messages.js';
import { isIndexedResponseCall, isResponsesCallStart } from '../gateway/wire/events-responses.js';
import { messagesWire } from '../gateway/wire/messages.js';
import { responsesWire } from '../gateway/wire/responses.js';
import { remoteModelClient } from './index.js';
import { remoteWireFor } from './wires.js';

const retry = { schedule: Schedule.recurs(0) };

it('does not treat an empty Responses refusal frame as a refusal', async () => {
  const { fetch } = fakeFetch([
    {
      ok: true,
      status: 200,
      body: '',
      chunks: sse(
        { type: 'response.refusal.delta', delta: '' },
        { type: 'response.output_text.delta', delta: 'Answer' },
        { type: 'response.completed', response: { status: 'completed' } }
      ),
    },
  ]);
  const client = remoteModelClient(
    {
      baseUrl: 'https://provider.example/v1',
      apiKind: 'responses',
      fetch,
      headers: () => Effect.succeed({}),
    },
    retry
  );
  const events = await Effect.runPromise(Stream.runCollect(client.stream(sampleRequest())));
  expect([...events].at(-1)).toMatchObject({ kind: 'done', stop: 'end' });
});

it('rejects max effort for direct Chat Completions before sending a request', async () => {
  const { fetch, calls } = fakeFetch([{ ok: true, status: 200, body: '', chunks: [] }]);
  const client = remoteModelClient(
    {
      baseUrl: 'https://provider.example/v1',
      apiKind: 'chat_completions',
      fetch,
      headers: () => Effect.succeed({}),
    },
    retry
  );
  const result = await Effect.runPromise(
    Effect.result(Stream.runDrain(client.stream({ ...sampleRequest(), effort: 'max' })))
  );
  expect(result).toMatchObject({ failure: { reason: 'unsupported' } });
  expect(calls).toHaveLength(0);
});

it('requires index keys on direct-provider call frames while gateway readers accept them without', () => {
  const chatCall = {
    choices: [
      {
        delta: {
          tool_calls: [{ id: 'call-1', function: { name: 'weather', arguments: '{}' } }],
        },
      },
    ],
  };
  expect(remoteWireFor('chat_completions').toParts?.(chatCall)).toBeUndefined();
  expect(completionsWire.toDelta(chatCall)).toEqual({
    kind: 'callStart',
    id: 'call-1',
    name: 'weather',
    text: '{}',
  });

  const responseCall = {
    type: 'response.output_item.added',
    item: { type: 'function_call', call_id: 'call-2', name: 'weather' },
  };
  expect(remoteWireFor('responses').toParts?.(responseCall)).toBeUndefined();
  expect(responsesWire.toDelta(responseCall)).toEqual({
    kind: 'callStart',
    id: 'call-2',
    name: 'weather',
  });

  const messageCall = {
    type: 'content_block_start',
    content_block: { type: 'tool_use', id: 'call-3', name: 'weather' },
  };
  expect(remoteWireFor('messages').toParts?.(messageCall)).toBeUndefined();
  expect(messagesWire.toDelta(messageCall)).toEqual({
    kind: 'callStart',
    id: 'call-3',
    name: 'weather',
  });
});

it('keeps one canonical Chat Completions schema for shared frames and their indexed variants', () => {
  const chatContinuation = {
    choices: [{ delta: { tool_calls: [{ function: { arguments: '{"city":' } }] } }],
  };
  expect(isChatCall(chatContinuation)).toBe(true);
  expect(isIndexedChatCall(chatContinuation)).toBeFalsy();

  const indexedChat = {
    choices: [
      { delta: { tool_calls: [{ index: 0, function: { arguments: '{"city":"Oslo"}' } }] } },
    ],
  };
  expect(isChatCall(indexedChat)).toBe(true);
  expect(isIndexedChatCall(indexedChat)).toBe(true);
});

it('keeps one canonical Responses schema for shared frames and their indexed variants', () => {
  const responseStart = {
    type: 'response.output_item.added',
    item: { type: 'function_call', call_id: 'call-2', name: 'weather' },
  };
  expect(isResponsesCallStart(responseStart)).toBe(true);
  expect(isIndexedResponseCall(responseStart)).toBeFalsy();
  expect(isIndexedResponseCall({ ...responseStart, output_index: 0 })).toBe(true);
});

it('keeps one canonical Messages schema for shared frames and their indexed variants', () => {
  const messageStart = {
    type: 'content_block_start',
    content_block: { type: 'tool_use', id: 'call-3', name: 'weather' },
  };
  expect(isMessagesCallStart(messageStart)).toBe(true);
  expect(isIndexedMessageCall(messageStart)).toBeFalsy();
  expect(isIndexedMessageCall({ ...messageStart, index: 0 })).toBe(true);
});

it('ignores opening arguments and input on gateway frames while indexed call frames validate them', () => {
  const responseCall = {
    type: 'response.output_item.added',
    item: {
      type: 'function_call',
      call_id: 'call-2',
      name: 'weather',
      arguments: 0,
    },
  };
  expect(responsesWire.toDelta(responseCall)).toEqual({
    kind: 'callStart',
    id: 'call-2',
    name: 'weather',
  });
  expect(
    isIndexedResponseCall({
      ...responseCall,
      output_index: 0,
    })
  ).toBeFalsy();

  const messageCall = {
    type: 'content_block_start',
    content_block: { type: 'tool_use', id: 'call-3', name: 'weather', input: 'not-an-object' },
  };
  expect(messagesWire.toDelta(messageCall)).toEqual({
    kind: 'callStart',
    id: 'call-3',
    name: 'weather',
  });
  expect(isIndexedMessageCall({ ...messageCall, index: 0 })).toBeFalsy();
});

const counted = (value: unknown) => {
  const proxies = new WeakMap<object, object>();
  let choicesReads = 0;
  const wrap = (current: unknown): unknown => {
    if (typeof current !== 'object' || current === null) {
      return current;
    }
    const cached = proxies.get(current);
    if (cached !== undefined) {
      return cached;
    }
    const proxy = new Proxy(current, {
      get(target, property, receiver) {
        if (target === value && property === 'choices') {
          choicesReads += 1;
        }
        return wrap(Reflect.get(target, property, receiver));
      },
    });
    proxies.set(current, proxy);
    return proxy;
  };
  return { value: wrap(value), choicesReads: () => choicesReads };
};

it('reads a chat frame once rather than once per independent validator', () => {
  const frame = { choices: [{ delta: { tool_calls: [{ index: 0, id: 'call-1' }] } }] };
  const gateway = counted(frame);
  const remote = counted(frame);
  expect(completionsWire.readFrame?.(gateway.value)?.part).toMatchObject({ kind: 'callStart' });
  // Typia reads the optional choices property three times, then extraction reads it once.
  expect(gateway.choicesReads()).toBe(4);
  const remoteFrame = remoteWireFor('chat_completions').readFrame?.(remote.value);
  expect(remoteFrame).toMatchObject({ parts: [{ kind: 'callStart' }], part: undefined });
  expect(remote.choicesReads()).toBe(4);
  expect(readChatFrame(frame)).not.toHaveProperty('fields');
});

it('keeps valid chat fields when unrelated fields are malformed', () => {
  const frame = {
    model: 42,
    usage: { prompt_tokens: 4, completion_tokens: 2 },
    choices: [{ delta: { content: 7, reasoning_content: 'thought' } }],
  };
  const gateway = completionsWire.readFrame?.(frame);
  expect(gateway?.part).toEqual({ kind: 'reasoning', text: 'thought' });
  expect(gateway?.usage).toMatchObject({ inputTokens: 4, outputTokens: 2 });
  const remote = remoteWireFor('chat_completions').readFrame?.(frame);
  expect(remote?.part).toEqual({ kind: 'reasoning', text: 'thought' });
  expect(remote?.usage).toMatchObject({ inputTokens: 4, outputTokens: 2 });
});

it('keeps remote indexed chat parts in order and latches only non-empty refusal', () => {
  const wire = remoteWireFor('chat_completions');
  const empty = wire.readFrame?.({ choices: [{ delta: { refusal: '' } }] });
  expect(empty?.stop).toBeUndefined();
  expect(empty?.parts).toEqual([{ kind: 'delta', text: '' }]);
  const indexed = wire.readFrame?.({
    choices: [
      {
        delta: {
          tool_calls: [
            { index: 1, id: 'call-b', function: { name: 'b', arguments: '{}' } },
            { index: 0, id: 'call-a', function: { name: 'a', arguments: '[]' } },
          ],
        },
      },
    ],
  });
  expect(indexed?.parts).toEqual([
    { kind: 'callStart', key: '1', id: 'call-b', name: 'b', text: '{}' },
    { kind: 'callStart', key: '0', id: 'call-a', name: 'a', text: '[]' },
  ]);
  const refused = wire.readFrame?.({ choices: [{ delta: { refusal: 'no' } }] });
  expect(refused?.stop).toBe('refusal');
  expect(wire.readFrame?.({ choices: [{ delta: { content: 'after' } }] })?.stop).toBe('refusal');
});

it('parses classified Chat Completions frames without re-dispatching through completionsWire.toDelta', () => {
  const toDelta = vi.spyOn(completionsWire, 'toDelta');
  const wire = remoteWireFor('chat_completions');
  try {
    expect(
      wire.toParts?.({
        choices: [
          {
            delta: {
              content: 'answer',
              reasoning_content: 'thinking',
              refusal: 'nope',
              tool_calls: [
                { index: 0, id: 'call-1', function: { name: 'weather', arguments: '{}' } },
              ],
            },
          },
        ],
      })
    ).toEqual([
      { kind: 'delta', text: 'answer' },
      { kind: 'reasoning', text: 'thinking' },
      { kind: 'delta', text: 'nope' },
      { kind: 'callStart', key: '0', id: 'call-1', name: 'weather', text: '{}' },
    ]);
    expect(wire.toParts?.({ choices: [{ delta: { content: 'plain' } }] })).toBeUndefined();
    expect(wire.toParts?.({ choices: [{ delta: { reasoning_content: 'hmm' } }] })).toBeUndefined();
    expect(toDelta).not.toHaveBeenCalled();
  } finally {
    toDelta.mockRestore();
  }
});

it('parses classified Responses frames without re-dispatching through responsesWire.toDelta', () => {
  const toDelta = vi.spyOn(responsesWire, 'toDelta');
  const wire = remoteWireFor('responses');
  try {
    expect(wire.toParts?.({ type: 'response.refusal.delta', delta: 'cannot comply' })).toEqual([
      { kind: 'delta', text: 'cannot comply' },
    ]);
    expect(
      wire.toParts?.({
        type: 'response.function_call_arguments.delta',
        output_index: 2,
        delta: '{"a":1}',
      })
    ).toEqual([{ kind: 'callArguments', key: '2', text: '{"a":1}' }]);
    expect(wire.toParts?.({ type: 'response.output_text.delta', delta: 'plain' })).toBeUndefined();
    expect(toDelta).not.toHaveBeenCalled();
  } finally {
    toDelta.mockRestore();
  }
});
