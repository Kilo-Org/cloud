import { Effect, Schedule, Stream } from 'effect';
import { expect, it, vi } from 'vitest';
import { fakeFetch, sampleRequest, sse } from '../gateway/fake.js';
import { completionsWire } from '../gateway/wire/completions.js';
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
