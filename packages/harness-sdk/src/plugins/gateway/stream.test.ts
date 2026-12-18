import { Effect, Result, Stream } from 'effect';
import { expect, it } from 'vitest';
import type { ApiKind } from '../../core/catalog.js';
import { fakeFetch, type Reply, sampleRequest, sse } from './fake.js';
import { testGateway } from './test-gateway.js';
import { ModelClient, ModelError, type ModelEvent } from '../../core/model.js';
import { indexedCall, limits } from './indexed-calls.js';

const collectOutcome = async (kinds: readonly ApiKind[], chunks: readonly string[]) => {
  const reply: Reply = { ok: true, status: 200, body: '', chunks };
  const { calls, fetch } = fakeFetch([reply]);
  const outcome = await ModelClient.pipe(
    Effect.map(client => client.stream(sampleRequest())),
    Stream.unwrap,
    Stream.runCollect,
    Effect.result,
    Effect.provide(testGateway({ fetch, kinds })),
    Effect.runPromise
  );
  return { calls, outcome };
};

const collect = async (kinds: readonly ApiKind[], chunks: readonly string[]) => {
  const { calls, outcome } = await collectOutcome(kinds, chunks);
  if (Result.isFailure(outcome)) {
    throw outcome.failure;
  }
  return { calls, events: [...outcome.success] };
};

const textOf = (events: readonly ModelEvent[]): string =>
  events
    .filter(event => event.kind === 'delta')
    .map(event => event.text)
    .join('');

const collectResult = async (chunks: readonly string[]) => {
  const { outcome } = await collectOutcome(['messages'], chunks);
  return outcome;
};

const usage = (inputTokens: number, outputTokens: number, cacheReadTokens = 0) => ({
  inputTokens,
  outputTokens,
  cacheReadTokens,
  cacheWriteTokens: 0,
});

it('streams the text of an Anthropic reply and ends with the token counts', async () => {
  const { calls, events } = await collect(
    ['messages'],
    sse(
      {
        type: 'message_start',
        message: { usage: { input_tokens: 5, cache_read_input_tokens: 95 } },
      },
      { type: 'content_block_delta', delta: { text: 'he' } },
      { type: 'content_block_delta', delta: { text: 'llo' } },
      { type: 'message_delta', delta: { stop_reason: 'end_turn' }, usage: { output_tokens: 4 } }
    )
  );
  expect(JSON.parse(calls[0]?.request.body ?? '')).toMatchObject({ stream: true });
  expect(textOf(events)).toBe('hello');
  expect(events.at(-1)).toEqual({ kind: 'done', usage: usage(5, 4, 95), stop: 'end' });
});

it('joins a delta that arrives split over two chunks', async () => {
  const [first, second] = [
    'data: {"type":"content_block_delta","delta":{"te',
    'xt":"split"}}\n\ndata: {"type":"message_delta","usage":{"output_tokens":1}}\n\n',
  ];
  const { events } = await collect(['messages'], [first ?? '', second ?? '']);
  expect(textOf(events)).toBe('split');
});

it('streams a completions reply and asks for its token counts', async () => {
  const { calls, events } = await collect(
    ['chat_completions'],
    sse(
      { choices: [{ delta: { content: 'hi' } }] },
      {
        choices: [],
        usage: {
          prompt_tokens: 10,
          completion_tokens: 2,
          prompt_tokens_details: { cached_tokens: 9 },
        },
      }
    )
  );
  expect(JSON.parse(calls[0]?.request.body ?? '')).toMatchObject({
    stream_options: { include_usage: true },
  });
  expect(textOf(events)).toBe('hi');
  expect(events.at(-1)).toMatchObject({ usage: { cacheReadTokens: 9, inputTokens: 1 } });
});

it('streams a responses reply and names the cache key', async () => {
  const { calls, events } = await collect(
    ['responses'],
    sse(
      { type: 'response.output_text.delta', delta: 'yo' },
      {
        type: 'response.completed',
        response: {
          usage: {
            input_tokens: 20,
            output_tokens: 2,
            input_tokens_details: { cached_tokens: 19 },
          },
        },
      }
    )
  );
  expect(JSON.parse(calls[0]?.request.body ?? '')).toMatchObject({ prompt_cache_key: 'ses_1' });
  expect(textOf(events)).toBe('yo');
  expect(events.at(-1)).toMatchObject({ usage: { cacheReadTokens: 19, inputTokens: 1 } });
});

it('counts a responses reply that stopped at the wall', async () => {
  /* The truncated frame carries its counts exactly as the finished one does.
     Reading only `response.completed` reports zero for a call that filled the
     window, and the session then believes it has room it does not have. */
  const { events } = await collect(
    ['responses'],
    sse(
      { type: 'response.output_text.delta', delta: 'cut' },
      {
        type: 'response.incomplete',
        response: {
          status: 'incomplete',
          incomplete_details: { reason: 'max_output_tokens' },
          usage: {
            input_tokens: 30,
            output_tokens: 8,
            input_tokens_details: { cached_tokens: 29 },
          },
        },
      }
    )
  );

  expect(events.at(-1)).toEqual({ kind: 'done', usage: usage(1, 8, 29), stop: 'maxTokens' });
});

const doneUsage = (events: readonly ModelEvent[]) => {
  const last = events.at(-1);
  return last?.kind === 'done' ? last.usage : undefined;
};

it('reads the cost the gateway reports for a completions reply', async () => {
  /* The gateway passes on what the provider billed. A caller showing what a
     chat cost reads this rather than multiplying a price list it cannot see
     the discounts of. */
  const { events } = await collect(
    ['chat_completions'],
    sse(
      { choices: [{ delta: { content: 'hi' } }] },
      { choices: [], usage: { prompt_tokens: 10, completion_tokens: 2, cost: 0.000_42 } }
    )
  );
  expect(doneUsage(events)).toEqual({ ...usage(10, 2), cost: 0.000_42 });
});

it('keeps the token counts when the reported cost is not a number', async () => {
  const { events } = await collect(
    ['chat_completions'],
    sse({ choices: [], usage: { prompt_tokens: 10, completion_tokens: 2, cost: '0.1' } })
  );
  expect(doneUsage(events)).toEqual(usage(10, 2));
});

it('keeps the input counts when a later frame echoes zeros', async () => {
  const { events } = await collect(
    ['messages'],
    sse(
      {
        type: 'message_start',
        message: { usage: { input_tokens: 3, cache_read_input_tokens: 11_822 } },
      },
      { type: 'content_block_delta', delta: { text: 'hi' } },
      {
        type: 'message_delta',
        usage: { input_tokens: 0, cache_read_input_tokens: 0, output_tokens: 42 },
      }
    )
  );

  expect(doneUsage(events)).toEqual(usage(3, 42, 11_822));
});

it('ignores a token count that JSON.parse turned into Infinity', async () => {
  const { events } = await collect(
    ['chat_completions'],
    ['data: {"usage":{"prompt_tokens":1e999,"completion_tokens":1}}\n\n']
  );

  expect(doneUsage(events)).toEqual(usage(0, 0));
});

it('fails the stream when the provider reports an error part way through it', async () => {
  /* Anthropic's streaming reference: "The API may occasionally send errors in
     the event stream", such as an `overloaded_error` that would be a 529 on a
     call that was not streamed. Swallowing the frame stores a truncated answer
     as a whole one, and every later request is built on it. */
  const { outcome } = await collectOutcome(
    ['messages'],
    sse(
      { type: 'message_start', message: { usage: { input_tokens: 5 } } },
      { type: 'content_block_delta', delta: { text: 'half an ans' } },
      { type: 'error', error: { type: 'overloaded_error', message: 'Overloaded' } }
    )
  );

  expect(outcome).toMatchObject({ failure: { reason: 'stream' } });
});

/** The responses shape puts its failure one level down, inside `response`. */
const responsesEnding = async (ending: unknown) => {
  const { outcome } = await collectOutcome(
    ['responses'],
    sse({ type: 'response.output_text.delta', delta: 'half an ans' }, ending)
  );
  return outcome;
};

it('fails the stream when the responses shape reports a failed response', async () => {
  /* `response.failed` carries its reason as `response.error`, so the frame has
     no top-level `error` to read. Letting it pass ends the stream on a `done`
     that says `unknown`, and the fragment is stored as a whole answer. */
  const result = await responsesEnding({
    type: 'response.failed',
    response: { status: 'failed', error: { code: 'server_error', message: 'went wrong' } },
  });

  expect(result).toMatchObject({ failure: { reason: 'stream' } });
});

it('lets a completed response through, error and all', async () => {
  /* This shape carries `error: null` inside `response` on every call that
     worked. A reader that takes the key for the failure marks every reply a
     failure. The frame is parsed from text because that is how it arrives, and
     because the package writes no `null` of its own. */
  const completed: unknown = JSON.parse(
    '{"type":"response.completed","response":{"status":"completed","error":null,' +
      '"usage":{"input_tokens":1,"output_tokens":1}}}'
  );
  const result = await responsesEnding(completed);

  expect(Result.isSuccess(result)).toBe(true);
});

it('fails the stream when tool call arguments or name exceed the limit', async () => {
  const fragment = { type: 'content_block_delta', delta: { partial_json: 'a'.repeat(1e6) } };
  const block = { type: 'tool_use', id: 'c', name: 'run' };
  const head = { type: 'content_block_start', content_block: block };
  const args = await collectResult(sse(head, fragment, fragment, fragment, fragment, fragment));
  const name = 'n'.repeat(limits.name + 1);
  const long = await collectResult(sse({ ...head, content_block: { ...block, name } }));
  expect(args).toMatchObject({ failure: { reason: 'stream' } });
  expect(long).toMatchObject({ failure: { reason: 'stream' } });
});

it('fails the stream on an oversized SSE frame or line and aborts the request', async () => {
  const line = `data: ${'x'.repeat(1024 * 1024)}\n`;
  const cases = [[line, line, line, line], ['a'.repeat(4 * 1024 * 1024 + 1)]];
  for (const item of await Promise.all(cases.map(c => collectOutcome(['messages'], c)))) {
    expect(item.outcome).toMatchObject({ failure: { reason: 'stream' } });
    expect(item.calls[0]?.request.signal?.aborted).toBe(true);
  }
});

const tally = () => ({ indexed: undefined, called: false, buffered: 0 });
const startCall = (state: ReturnType<typeof tally>, id: string, text = '') =>
  indexedCall(state, { kind: 'callStart', id, name: 'run', text }, id);

it('fails when too many indexed tool calls are open', () => {
  const state = tally();
  for (let count = 0; count < limits.indexed; count += 1) {
    startCall(state, `${count}`);
  }
  const over = { kind: 'callStart' as const, id: 'x', name: 'run' };
  expect(() => indexedCall(state, over, 'x')).toThrow(ModelError);
});

it('fails when an indexed tool call name exceeds the limit', () => {
  const state = tally();
  indexedCall(state, { kind: 'callStart', id: 'n', name: '' }, 'n');
  indexedCall(state, { kind: 'callArguments', text: '', name: 'n'.repeat(limits.name) }, 'n');
  const long = { kind: 'callArguments' as const, text: '', name: 'n' };
  expect(() => indexedCall(state, long, 'n')).toThrow(ModelError);
});

it('fails when open tool calls buffer more than the limit', () => {
  const state = tally();
  const text = 'a'.repeat(3 * 1024 * 1024);
  startCall(state, '1', text);
  startCall(state, '2', text);
  expect(() => startCall(state, '3', text)).toThrow(ModelError);
});

it('counts an open tool call id against the buffer and frees it on close', () => {
  const state = tally();
  const id = 'i'.repeat(3 * 1024 * 1024);
  const open = (key: string) =>
    indexedCall(state, { kind: 'callStart', id, name: 'run' }, key);
  open('a');
  open('b');
  expect(state.buffered).toBe(2 * (id.length + 3));
  expect(() => open('c')).toThrow(ModelError);
  indexedCall(state, { kind: 'callEnd' }, 'a');
  expect(state.buffered).toBe(id.length + 3);
  open('c');
  expect(state.buffered).toBe(2 * (id.length + 3));
  expect(() => open('d')).toThrow(ModelError);
});
