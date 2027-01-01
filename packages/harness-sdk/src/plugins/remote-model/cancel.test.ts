import { Deferred, Effect, Fiber, Result, Schedule, Stream } from 'effect';
import { expect, it, vi } from 'vitest';
import type { AbortLike, FetchLike, HttpResponse } from '../../core/fetch.js';
import { webFetch } from '../fetch/web.js';
import { sampleRequest, sse } from '../gateway/fake.js';
import { remoteModelClient, type RemoteModelConfig } from './index.js';

const configFor = (fetch: FetchLike): RemoteModelConfig => ({
  baseUrl: 'https://provider.example/v1',
  apiKind: 'chat_completions',
  fetch,
  headers: () => Effect.succeed({}),
});
const retry = { schedule: Schedule.recurs(0) };
const resultFor = (config: RemoteModelConfig, policy = retry) =>
  Effect.runPromise(
    Stream.runDrain(remoteModelClient(config, policy).stream(sampleRequest())).pipe(Effect.result)
  );
const statusResponse = (
  overrides: Partial<HttpResponse> & { readonly body?: unknown } = {}
): HttpResponse & { readonly body?: unknown } => ({
  ok: false,
  status: 503,
  text: () => Promise.resolve('private-key'),
  ...overrides,
});
const withStubbedFetch = async (
  runtimeFetch: ReturnType<typeof vi.fn>,
  run: () => Promise<void>
): Promise<void> => {
  vi.stubGlobal('fetch', runtimeFetch);
  try {
    await run();
  } finally {
    vi.unstubAllGlobals();
  }
};
interface AbortEvents extends AbortLike {
  readonly addEventListener: (event: 'abort', listener: () => void) => void;
}
const hasAbortEvents = (signal: AbortLike | undefined): signal is AbortEvents =>
  signal !== undefined &&
  'addEventListener' in signal &&
  typeof signal.addEventListener === 'function';

it('aborts a pending request when a connection-check deadline expires', async () => {
  const observed: { signal: AbortLike | undefined } = { signal: undefined };
  const fetch: FetchLike = (_url, request) => {
    observed.signal = request.signal;
    return Promise.withResolvers<HttpResponse>().promise;
  };
  const result = await Effect.runPromise(
    Stream.runDrain(remoteModelClient(configFor(fetch), retry).stream(sampleRequest())).pipe(
      Effect.timeout('10 millis'),
      Effect.result
    )
  );
  expect(Result.isFailure(result)).toBe(true);
  expect(observed.signal?.aborted).toBe(true);
});

it('owns the abort handle until the consumer stops reading, not only until headers arrive', async () => {
  const observed: { signal: AbortLike | undefined } = { signal: undefined };
  const ready = await Effect.runPromise(Deferred.make<boolean>());
  const stopped = Promise.withResolvers<void>();
  const frames = async function* frames(): AsyncIterable<string> {
    yield sse({ choices: [{ delta: { content: 'first' } }] })[0] ?? '';
    await stopped.promise;
  };
  const fetch: FetchLike = (_url, request) => {
    observed.signal = request.signal;
    if (hasAbortEvents(observed.signal)) {
      observed.signal.addEventListener('abort', () => {
        stopped.resolve();
      });
    }
    return Promise.resolve({
      ok: true,
      status: 200,
      text: () => Promise.resolve(''),
      stream: frames,
    });
  };
  await Effect.runPromise(
    Effect.gen(function* () {
      const reading = yield* Effect.forkChild(
        remoteModelClient(configFor(fetch), retry)
          .stream(sampleRequest())
          .pipe(Stream.runForEach(() => Deferred.succeed(ready, true)))
      );
      yield* Deferred.await(ready);
      expect(observed.signal?.aborted).toBeFalsy();
      yield* Fiber.interrupt(reading);
      expect(observed.signal?.aborted).toBe(true);
    })
  );
});

it('ignores response cancel failures without masking status errors or leaking secrets', async () => {
  let cancels = 0;
  const rejecting: FetchLike = () =>
    Promise.resolve(
      statusResponse({
        cancel: () => {
          cancels += 1;
          return Promise.reject(new Error('private-key'));
        },
      })
    );
  const throwing: FetchLike = () =>
    Promise.resolve(
      statusResponse({
        cancel: () => {
          cancels += 1;
          throw new Error('private-key');
        },
      })
    );
  const results = await Promise.all(
    [rejecting, throwing].map(fetch => resultFor(configFor(fetch)))
  );
  for (const result of results) {
    expect(result).toMatchObject({ failure: { reason: 'status', status: 503 } });
    expect(JSON.stringify(result)).not.toContain('private-key');
  }
  expect(cancels).toBe(2);
});

it('drains stream-only non-2xx responses only up to the bounded limit and closes the iterator', async () => {
  let consumed = 0;
  let closed = false;
  const fetch: FetchLike = () =>
    Promise.resolve(
      statusResponse({
        text: () => Promise.reject(new Error('text should not be read')),
        stream: () =>
          (async function* chunks(): AsyncIterable<string> {
            try {
              for (let index = 0; index < 3; index += 1) {
                consumed += 1;
                yield 'x'.repeat(4096);
              }
            } finally {
              closed = true;
            }
          })(),
      })
    );
  const result = await resultFor(configFor(fetch));
  expect(result).toMatchObject({ failure: { reason: 'status', status: 503 } });
  expect(consumed).toBe(2);
  expect(closed).toBe(true);
});

it('stops draining a non-2xx stream that yields no characters', async () => {
  let consumed = 0;
  let closed = false;
  const fetch: FetchLike = () =>
    Promise.resolve(
      statusResponse({
        text: () => Promise.reject(new Error('text should not be read')),
        stream: () =>
          (async function* chunks(): AsyncIterable<string> {
            try {
              for (let index = 0; index < 256; index += 1) {
                consumed += 1;
                yield '';
              }
            } finally {
              closed = true;
            }
          })(),
      })
    );
  const result = await resultFor(configFor(fetch));
  expect(result).toMatchObject({ failure: { reason: 'status', status: 503 } });
  expect(consumed).toBe(64);
  expect(closed).toBe(true);
});

it('falls back to reading text when a non-2xx response has neither cancel nor stream', async () => {
  let reads = 0;
  const fetch: FetchLike = () =>
    Promise.resolve(
      statusResponse({
        text: () => {
          reads += 1;
          return Promise.resolve('private-key');
        },
      })
    );
  const result = await resultFor(configFor(fetch));
  expect(result).toMatchObject({ failure: { reason: 'status', status: 503 } });
  expect(reads).toBe(1);
  expect(JSON.stringify(result)).not.toContain('private-key');
});

it('cancels bodiless non-2xx responses without reading their text', async () => {
  let reads = 0;
  const runtimeFetch = vi.fn(() =>
    Promise.resolve(
      statusResponse({
        text: () => {
          reads += 1;
          return Promise.resolve('private-key');
        },
        body: Object.getPrototypeOf(Object.prototype),
      })
    )
  );
  await withStubbedFetch(runtimeFetch, async () => {
    const result = await resultFor(configFor(webFetch));
    expect(result).toMatchObject({ failure: { reason: 'status', status: 503 } });
    expect(reads).toBe(0);
  });
});
