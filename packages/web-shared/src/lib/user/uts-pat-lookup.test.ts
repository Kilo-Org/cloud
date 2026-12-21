import { afterEach, describe, expect, test } from '@jest/globals';
import { httpsPatLookup } from './uts-pat-lookup';

const ISSUER = 'https://uts.test';
const URL_UNDER_TEST = `${ISSUER}/internal/pats/lookup`;
const HASH = 'a'.repeat(64);

type Streamed = { response: Response; cancelled: () => boolean };

/** A response whose body streams `chunks`, with no `Content-Length`, and records cancellation. */
function streamed(
  chunks: readonly Uint8Array[],
  init: { status: number; headers?: Record<string, string> }
): Streamed {
  let cancelled = false;
  let index = 0;
  const body = new ReadableStream<Uint8Array>({
    pull(controller) {
      const chunk = chunks[index];
      index++;
      if (chunk === undefined) controller.close();
      else controller.enqueue(chunk);
    },
    cancel() {
      cancelled = true;
    },
  });
  return {
    response: new Response(body, { status: init.status, headers: init.headers }),
    cancelled: () => cancelled,
  };
}

/** A response whose body never yields and whose cancel never settles, recording the cancel. */
function stuck(status: number): Streamed {
  let cancelled = false;
  const body = new ReadableStream<Uint8Array>({
    pull: () => new Promise<void>(() => {}),
    cancel() {
      cancelled = true;
      return Promise.withResolvers<void>().promise;
    },
  });
  return { response: new Response(body, { status }), cancelled: () => cancelled };
}

function json(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json' },
  });
}

const lookup = httpsPatLookup(ISSUER, async () => 'workload-token');

afterEach(() => {
  jest.restoreAllMocks();
});

describe('the HTTPS PAT lookup transport', () => {
  test('posts the hash with the workload token and returns the 200 answer', async () => {
    const fetchSpy = jest.spyOn(globalThis, 'fetch').mockResolvedValue(
      json({
        status: 'found',
        record: {
          patId: 'pat-1',
          subject: 'subject-1',
          audience: 'kilo-api',
          scope: 'kilo-api:profile.read',
          org: null,
          expiresAt: 2_000_000_000,
        },
      })
    );

    await expect(lookup.lookup(HASH)).resolves.toMatchObject({ status: 'found' });

    expect(fetchSpy).toHaveBeenCalledWith(URL_UNDER_TEST, {
      method: 'POST',
      signal: expect.any(AbortSignal),
      headers: { 'content-type': 'application/json', authorization: 'Bearer workload-token' },
      body: JSON.stringify({ hash: HASH }),
      redirect: 'manual',
      cache: 'no-store',
    });
  });

  test.each([
    [200, 'not_found', undefined],
    [429, 'rate_limited', 3],
    [503, 'unavailable', 60],
  ] as const)(
    'keeps the answer a %i carries, including its retry time',
    async (status, name, retryAfterSeconds) => {
      jest
        .spyOn(globalThis, 'fetch')
        .mockResolvedValue(
          json(
            { status: name, ...(retryAfterSeconds !== undefined && { retryAfterSeconds }) },
            status
          )
        );

      const answer = await lookup.lookup(HASH);

      expect(answer).toEqual({
        status: name,
        ...(retryAfterSeconds !== undefined && { retryAfterSeconds }),
      });
    }
  );

  test.each([
    ['an answer of another status', 200, 'unavailable'],
    ['a rate-limited answer at 200', 200, 'rate_limited'],
    ['an unavailable answer at 429', 429, 'unavailable'],
    ['an answer with no status', 200, undefined],
  ] as const)('fails a 200/429/503 answer that names %s', async (_name, status, answer) => {
    jest
      .spyOn(globalThis, 'fetch')
      .mockResolvedValue(json(answer === undefined ? {} : { status: answer }, status));

    await expect(lookup.lookup(HASH)).rejects.toThrow(/answered/);
  });

  test.each([400, 401, 403, 405, 500] as const)(
    'fails a %i without reading its body',
    async status => {
      const body = streamed([new TextEncoder().encode('{"error":"no"}')], { status });
      jest.spyOn(globalThis, 'fetch').mockResolvedValue(body.response);

      await expect(lookup.lookup(HASH)).rejects.toThrow(String(status));
      expect(body.cancelled()).toBe(true);
    }
  );

  test('cancels a streamed body that runs past the bound without a content length', async () => {
    const oversized = Array.from({ length: 40 }, () => new Uint8Array(256).fill(0x20));
    const body = streamed(oversized, { status: 200 });
    jest.spyOn(globalThis, 'fetch').mockResolvedValue(body.response);

    await expect(lookup.lookup(HASH)).rejects.toThrow(/too large/);
    expect(body.cancelled()).toBe(true);
  });

  test.each([200, 401] as const)(
    'settles inside the deadline when a %i body cancels without ever settling',
    async status => {
      const body = stuck(status);
      jest.spyOn(globalThis, 'fetch').mockResolvedValue(body.response);

      await expect(lookup.lookup(HASH, AbortSignal.timeout(40))).rejects.toBeDefined();
      expect(body.cancelled()).toBe(true);
    },
    10_000
  );

  test('reads nothing when the verifier deadline aborts the credential wait', async () => {
    const fetchSpy = jest.spyOn(globalThis, 'fetch');
    const waiting = httpsPatLookup(ISSUER, () => Promise.withResolvers<string>().promise);
    const deadline = AbortSignal.timeout(5);

    await expect(waiting.lookup(HASH, deadline)).rejects.toBeDefined();
    expect(fetchSpy).not.toHaveBeenCalled();
  });
});
