import { Effect, Option, Result, Stream } from 'effect';
import { expect, it } from 'vitest';
import type { ApiKind } from '../../core/catalog.js';
import { fakeFetch, type Reply, sampleRequest, sse, toAsync } from './fake.js';
import { testGateway } from './test-gateway.js';
import type { FetchLike } from '../../core/fetch.js';
import type { OrgContext } from './http.js';
import { ModelClient, type ModelEvent, type ModelRequest, zeroUsage } from '../../core/model.js';
import { TokenError, type TokenSourceService } from '../../core/token.js';

/** These are the transport's tests: one short answer, told the same way twice. */
const chunks = sse(
  {
    type: 'message_start',
    message: {
      usage: { input_tokens: 7, cache_read_input_tokens: 900, cache_creation_input_tokens: 100 },
    },
  },
  { type: 'content_block_delta', delta: { text: 'hi' } },
  { type: 'message_delta', delta: { stop_reason: 'end_turn' }, usage: { output_tokens: 3 } }
);

const reply: Reply = { ok: true, status: 200, body: '', chunks };

/** What the old non-streamed reply used to be: the answer, the cost, the end. */
const summary = (events: readonly ModelEvent[]) => {
  const last = events.at(-1);
  const done = last?.kind === 'done' ? last : undefined;
  return {
    content: events
      .filter(event => event.kind === 'delta')
      .map(event => event.text)
      .join(''),
    usage: done?.usage ?? zeroUsage,
    stop: done?.stop ?? 'unknown',
  };
};

const call = async (options: {
  readonly org?: OrgContext;
  readonly kinds?: readonly ApiKind[];
  readonly replies?: readonly Reply[];
  readonly token?: TokenSourceService;
  readonly request?: ModelRequest;
}) => {
  const { calls, fetch } = fakeFetch(options.replies ?? [reply]);
  const result = await ModelClient.pipe(
    Effect.map(client => client.stream(options.request ?? sampleRequest())),
    Stream.unwrap,
    Stream.runCollect,
    Effect.map(collected => summary([...collected])),
    Effect.result,
    Effect.provide(
      testGateway({
        baseUrl: 'https://app.kilocode.ai/',
        fetch,
        retries: 2,
        ...(options.org === undefined ? {} : { org: options.org }),
        ...(options.kinds === undefined ? {} : { kinds: options.kinds }),
        ...(options.token === undefined ? {} : { token: options.token }),
      })
    ),
    Effect.runPromise
  );
  return { calls, result };
};

it('posts to the messages endpoint with a bearer token', async () => {
  const { calls } = await call({});
  expect(calls[0]?.url).toBe('https://app.kilocode.ai/api/gateway/v1/messages');
  expect(calls[0]?.request.headers).toEqual({
    'content-type': 'application/json',
    authorization: 'Bearer tok',
    'x-kilo-session': 'ses_1',
  });
});

/* The gateway hashes this header into the upstream provider's cache key and
   into the seed that keeps one conversation on one provider. A call that sends
   none gets neither, so the session id travels on every shape. */
it('names the session on every shape, so the gateway can key the cache by it', async () => {
  const sent = await Promise.all(
    (['messages', 'responses', 'chat_completions'] as const).map(kind => call({ kinds: [kind] }))
  );
  for (const { calls } of sent) {
    expect(calls[0]?.request.headers['x-kilo-session']).toBe('ses_1');
  }
});

it('sends no session header for a request that names no session', async () => {
  const { cacheKey, ...anonymous } = sampleRequest();
  expect(cacheKey).toBe('ses_1');
  const { calls } = await call({ request: anonymous });
  expect(calls[0]?.request.headers['x-kilo-session']).toBeUndefined();
});

it('names the organization when the context is an organization', async () => {
  const { calls } = await call({ org: { kind: 'organization', id: 'org_1' } });
  expect(calls[0]?.request.headers['x-kilocode-organizationid']).toBe('org_1');
});

it('marks a cache breakpoint on the system block and on the last message', async () => {
  const { calls } = await call({});
  expect(JSON.parse(calls[0]?.request.body ?? '')).toMatchObject({
    system: [{ cache_control: { type: 'ephemeral' } }],
    messages: [
      { content: [{ text: 'a' }] },
      { content: [{ cache_control: { type: 'ephemeral' } }] },
    ],
  });
});

it('reads the token counts out of the stream', async () => {
  const { result } = await call({});
  expect(Result.getOrThrow(result)).toEqual({
    content: 'hi',
    usage: { inputTokens: 7, outputTokens: 3, cacheReadTokens: 900, cacheWriteTokens: 100 },
    stop: 'end',
  });
});

it('prefers messages over the other two shapes', async () => {
  const { calls } = await call({ kinds: ['chat_completions', 'responses', 'messages'] });
  expect(calls[0]?.url).toMatch(/\/messages$/u);
});

it('falls back to the completions shape when a model speaks only that', async () => {
  const completion: Reply = {
    ok: true,
    status: 200,
    body: '',
    chunks: sse(
      { choices: [{ delta: { content: 'hi' } }] },
      {
        usage: {
          prompt_tokens: 10,
          completion_tokens: 3,
          prompt_tokens_details: { cached_tokens: 9 },
        },
      }
    ),
  };
  const { calls, result } = await call({ kinds: ['chat_completions'], replies: [completion] });
  expect(calls[0]?.url).toMatch(/\/chat\/completions$/u);
  expect(Result.getOrThrow(result).usage).toEqual({
    inputTokens: 1,
    outputTokens: 3,
    cacheReadTokens: 9,
    cacheWriteTokens: 0,
  });
});

it('reports that a model speaks no shape the gateway serves', async () => {
  const { calls, result } = await call({ kinds: [] });
  expect(calls).toHaveLength(0);
  expect(result).toMatchObject({ failure: { reason: 'unsupported' } });
});

it('reports the status when the gateway rejects the call', async () => {
  const rejected: Reply = { ok: false, status: 402, body: 'no credit' };
  const { calls, result } = await call({ replies: [rejected] });
  expect(calls).toHaveLength(1);
  expect(result).toMatchObject({ failure: { reason: 'status', status: 402 } });
});

it('keeps the name of a refusal and nothing else of its body', async () => {
  const body = JSON.stringify({ error_type: 'usage_limit_exceeded', echoed: 'SYN_ECHO' });
  const named = await call({ replies: [{ ok: false, status: 402, body }] });
  expect(named.result).toMatchObject({
    failure: { cause: JSON.stringify({ error_type: 'usage_limit_exceeded' }) },
  });

  const bodies = ['refused SYN_ECHO', JSON.stringify({ error_type: 'SYN_ECHO' })];
  const unnamed = await Promise.all(
    bodies.map(text => call({ replies: [{ ok: false, status: 400, body: text }] }))
  );
  for (const { result } of unnamed) {
    expect(result).toMatchObject({
      failure: { status: 400, cause: 'The gateway answered with status 400' },
    });
  }
});

it('sends no ambient credentials and stops reading a refusal that never ends', async () => {
  const seen = { chunks: 0, closed: false, credentials: '' };
  const endless = async function* endless(): AsyncIterable<string> {
    try {
      for (;;) {
        seen.chunks += 1;
        yield await Promise.resolve('x'.repeat(1024));
      }
    } finally {
      seen.closed = true;
    }
  };
  const fetch: FetchLike = (_url, request) => {
    seen.credentials = request.credentials ?? 'missing';
    return Promise.resolve({
      ok: false,
      status: 400,
      text: () => Promise.reject(new Error('the whole body was read')),
      stream: endless,
    });
  };
  const result = await ModelClient.pipe(
    Effect.map(client => client.stream(sampleRequest())),
    Stream.unwrap,
    Stream.runCollect,
    Effect.result,
    Effect.provide(testGateway({ fetch, retries: 0 })),
    Effect.runPromise
  );
  expect(result).toMatchObject({ failure: { reason: 'status', status: 400 } });
  expect(seen).toEqual({ chunks: 8, closed: true, credentials: 'omit' });
});

it('tries again after a rate limit and then succeeds', async () => {
  const limited: Reply = { ok: false, status: 429, body: 'slow down' };
  const { calls, result } = await call({ replies: [limited, limited, reply] });
  expect(calls).toHaveLength(3);
  expect(Result.getOrThrow(result).content).toBe('hi');
});

it('reports a credential it could not get as a transport failure, and asks again', async () => {
  /* The token is read inside the retried effect, so a source that refreshes
     gets another chance rather than failing the call. That is why a token
     failure is a transport failure: it is the one kind of failure this
     package cannot tell from a flaky network. */
  let asked = 0;
  const refusing: TokenSourceService = {
    /* Suspended, so the count follows the runs. A `get` that does its work
       while building the effect is asked once however often the call is
       retried, because the retry re-runs the effect it was given. */
    get: () =>
      Effect.suspend(() => {
        asked += 1;
        return Effect.fail(new TokenError({ cause: 'no session' }));
      }),
  };
  const { calls, result } = await call({ token: refusing });

  expect(asked).toBe(3);
  expect(calls).toHaveLength(0);
  expect(Result.getFailure(result).pipe(Option.map(error => error.reason))).toStrictEqual(
    Option.some('transport')
  );
});

it('does not try again on a status the gateway will answer the same way', async () => {
  /* A bad request, a bad token or an unknown model answers the same on the
     fourth attempt as on the first. Retrying one costs three more requests and
     three more waits, and hides the real reason behind the last of them. */
  const refused: Reply = { ok: false, status: 400, body: 'max_tokens is required' };
  const { calls, result } = await call({ replies: [refused, reply, reply, reply] });

  expect(calls).toHaveLength(1);
  expect(Result.getFailure(result).pipe(Option.map(error => error.status))).toStrictEqual(
    Option.some(400)
  );
});

it('gives up after the retry budget and reports the last status', async () => {
  const limited: Reply = { ok: false, status: 429, body: 'slow down' };
  const { calls, result } = await call({ replies: [limited] });

  /* Two retries on top of the first attempt. A budget that never ran out
     would hold the caller forever on an outage that does not clear. */
  expect(calls).toHaveLength(3);
  expect(result).toMatchObject({ failure: { reason: 'status', status: 429 } });
});

it('retries a transport failure, which carries no status to judge', async () => {
  const calls: string[] = [];
  const failing: FetchLike = (url, request) => {
    calls.push(url);
    return calls.length < 3
      ? Promise.reject(new Error('socket hang up'))
      : Promise.resolve({
          ok: true,
          status: 200,
          text: () => Promise.resolve(''),
          stream: () => toAsync(chunks),
          request,
        });
  };
  const result = await ModelClient.pipe(
    Effect.map(client => client.stream(sampleRequest())),
    Stream.unwrap,
    Stream.runCollect,
    Effect.map(collected => summary([...collected])),
    Effect.result,
    Effect.provide(testGateway({ fetch: failing, retries: 2 })),
    Effect.runPromise
  );

  expect(calls).toHaveLength(3);
  expect(Result.getOrThrow(result).content).toBe('hi');
});
